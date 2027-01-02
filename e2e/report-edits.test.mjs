import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { serveStatic } from "@hono/node-server/serve-static";
import { chromium } from "playwright-core";
import { chooseOption, openPage } from "../tests/controls.mjs";
import { foreground, holdResponse, settle } from "../tests/foreground.mjs";
import { at, clientA, day, generationFixture, material, month, projectA, report } from "../packages/core-server/test/generation-fixture.mjs";

function serve(app) {
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  return app;
}
const text = "失いたくない修正";
const entry = { id: "00000000-0000-4000-8000-000000000901", project_id: projectA, type: "work", billable: true, start: at(day, "10:00"), end: at(day, "11:00"), description: "架空の作業" };

/** The owner with two saved versions of the day, the later one open. */
async function owner(t, width, colorScheme) {
  const f = await generationFixture(t, { serve, reports: { version: "v1" } });
  f.upstream.entries = [{ ...entry }];
  const ids = [];
  for (let n = 0; n < 2; n++) { ids.push(await f.draft(clientA, day, "bullets")); await f.settled(clientA, day, ids[n]); }
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme, viewport: { width, height: 900 }, locale: "ja-JP", reducedMotion: "reduce" });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  const button = name => page.getByRole("button", { name, exact: true, disabled: false });
  const shot = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}-${width}-${colorScheme}.png`), fullPage: !name.endsWith("dialog") });
  };
  await page.goto(f.origin + "/?view=settings");
  await button("ログイン").press("Enter");
  await page.getByLabel("組織", { exact: true }).waitFor();
  const body = page.getByLabel("報告書本文（1 版）");
  async function open(period = day) {
    await page.goto(f.origin + "/?view=report-drafts&client=" + clientA);
    await chooseOption(page.getByLabel("報告の種類"), period.length === 7 ? "月報" : "日報");
    await page.getByLabel("報告の対象月").press("Enter");
    await page.getByRole("option", { name: month }).click();
    if (period.length === 10) await page.getByRole("textbox", { name: "報告の対象日" }).fill(period);
  }
  async function edit() {
    await open();
    await button("原本 2 を確認・編集").press("Enter");
    await body.fill(text);
  }
  return { f, ids, page, button, shot, body, open, edit, question: page.getByRole("dialog", { name: "保存していない変更があります" }) };
}

for (const [width, scheme] of [[375, "dark"], [1280, "light"]]) {
  test(`giving up a text holds for whatever is on screen by then, at ${width}px`, { timeout: 120_000 }, async t => {
    const { f, page, button, body, edit, question } = await owner(t, width, scheme);
    const directory = f.origin + "/v1/extensions?clientId=" + clientA;
    const kind = page.getByLabel("報告の種類");
    const ways = {
      "the kind": [() => kind.press("Enter").then(() => page.getByRole("option", { name: "月報" }).click()), async () => {
        await button("下書きを作成").waitFor();
        assert.equal((await kind.innerText()).trim(), "月報");
      }],
      "the date": [() => page.getByRole("textbox", { name: "報告の対象日" }).fill(month + "-16"), async () => {
        await button("下書きを作成").waitFor();
        assert.equal(await page.getByRole("textbox", { name: "報告の対象日" }).inputValue(), month + "-16");
      }],
      "closing the text": [() => button("本文の確認を閉じる").press("Enter"), () => button("原本 2 を確認・編集").waitFor()],
      "another version": [() => button("原本 1 を確認・編集").press("Enter"), () => page.getByText("過去の原本です。", { exact: false }).waitFor()],
      "the client": [() => page.getByLabel("対象クライアント").press("Enter").then(() => page.getByRole("option", { name: "架空B社" }).click()), async () => {
        await button("下書きを作成").waitFor();
        assert.equal((await page.getByLabel("対象クライアント").innerText()).trim(), "架空B社");
      }],
      "the menu": [() => openPage(page, "接続"), () => page.getByRole("heading", { level: 1, name: "接続" }).waitFor()],
      // Last, because it leaves a third version behind.
      "a new version": [() => button("新しい版を作成").press("Enter"), () => page.getByText("版 3（採用", { exact: false }).waitFor()],
    };
    for (const [name, [leaving, arrived]] of Object.entries(ways)) for (const during of name === "a new version" ? [false] : [true, false]) {
      await t.test(`${name}, answered ${during ? "during" : "after"} the check`, async () => {
        await edit();
        await leaving();
        await question.waitFor();
        // The owner had been away for a moment, so the settings are checked below the question.
        const held = await holdResponse(page, directory, "GET");
        await foreground(page, "focus");
        assert.equal(await held.captured, 200);
        await body.waitFor({ state: "detached" });
        const discard = () => question.getByRole("button", { name: "破棄して移動" }).press("Enter");
        if (during) { await discard(); await held.release(); } else { await held.release(); await body.waitFor(); await discard(); }
        await question.waitFor({ state: "detached" });
        await arrived();
        await settle(page);
        assert.ok(!(await page.locator("textarea").evaluateAll(all => all.map(area => area.value))).includes(text));
        assert.equal(await page.getByText("保存できなかった文").count(), 0);
      });
    }
  });

  test(`a text that is not accepted stays for copying, at ${width}px`, { timeout: 90_000 }, async t => {
    const { f, page, button, shot, body, edit, question } = await owner(t, width, scheme);
    const label = `架空A社　${day}　原本 2`;
    const kept = page.getByLabel(label);
    for (const status of [409, 401, 403, 404]) await t.test(`a save answered with ${status}`, async () => {
      await edit();
      const refuse = route => route.request().method() === "POST" ? route.fulfill({ status }) : route.fallback();
      await page.route("**/v1/reports/**", refuse);
      await button("修正を保存").press("Enter");
      await page.getByRole("heading", { name: "保存できなかった文" }).waitFor();
      await page.unroute("**/v1/reports/**", refuse);
      assert.equal(await kept.inputValue(), text);
      assert.equal(await kept.isEditable(), false);
      await shot("report-refused");
      await button("文をコピー").press("Enter");
      await page.getByText("コピーしました").waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
      // It stays while the owner looks for the draft again, and asks before the page goes.
      await button("下書きの履歴を更新").press("Enter");
      await button("原本 2 を確認・編集").press("Enter");
      await body.waitFor();
      assert.notEqual(await body.inputValue(), text);
      await chooseOption(page.getByLabel("報告の種類"), "月報");
      assert.equal(await kept.inputValue(), text);
      await openPage(page, "接続");
      await question.getByRole("button", { name: "編集を続ける" }).press("Enter");
      await button("この文を破棄").press("Enter");
      await kept.waitFor({ state: "detached" });
      await openPage(page, "接続");
      await page.getByRole("heading", { level: 1, name: "接続" }).waitFor();
    });
    await t.test("a check of the settings that takes the place of the text away", async () => {
      await edit();
      const { months } = f.offered;
      f.offered.months = () => [];
      await button("再読み込み").press("Enter");
      await page.getByText("報告書を作成できる月がありません。").waitFor();
      assert.equal(await kept.inputValue(), text);
      f.offered.months = months;
    });
  });

  test(`what has changed since a draft was written is told before it is approved, at ${width}px`, { timeout: 90_000 }, async t => {
    const { f, ids, page, button, shot, body, open } = await owner(t, width, scheme);
    const pc = await f.device("机のPC");
    await f.assign("app-a", projectA);
    await open();
    await button("原本 2 を確認・編集").press("Enter");
    await body.waitFor();
    const warning = page.getByText("承認や提出の前に確認してください");
    await button("この版を承認").waitFor();
    assert.equal(await warning.count(), 0);
    // Only the time has changed. The draft is the same.
    f.upstream.entries[0].end = at(day, "12:00");
    await open();
    await button("原本 2 を確認・編集").press("Enter");
    const editor = page.getByRole("region", { name: "報告書の確認" });
    await editor.getByText("作成後に時間記録が変わりました。", { exact: false }).waitFor();
    await shot("report-time-changed");
    await button("この版を承認").press("Enter");
    const doubt = page.getByRole("dialog", { name: "次の点を確認して承認しますか" });
    await doubt.getByText("作成後に時間記録が変わりました。", { exact: false }).waitFor();
    await shot("report-time-dialog");
    await doubt.getByRole("button", { name: "確認したので承認" }).press("Enter");
    await page.getByText("本文 1 版　承認済み", { exact: true }).waitFor();
    f.upstream.entriesRead = () => { throw new Error("架空の障害"); };
    await open();
    await button("原本 2 を確認・編集").press("Enter");
    await editor.getByText("作成後に時間記録が変わったかを確認できません。").waitFor();
    f.upstream.entriesRead = undefined;

    // A daily report of deleted materials is not read by its month until it is approved, and says so.
    await pc.materials(material("r1", "消す作業", { at: at(month + "-10", "10:00") }));
    const daily = await f.draft(clientA, month + "-10");
    assert.equal(await pc.result(await pc.claim(), { text: report("消した作業の日報") }), 204);
    await f.settled(clientA, month + "-10", daily);
    assert.equal((await f.request("/v1/workspaces/delete-materials", "POST", { workspace: "app-a" })).status, 200);
    await open(month + "-10");
    await button("原本 1 を確認・編集").press("Enter");
    await editor.getByText("元の素材のうち 1 件を削除しました。", { exact: false }).waitFor();
    await page.getByText("この日報は、承認するまで月報の材料に使いません。").waitFor();
    await shot("report-deleted-materials");

    // Waiting, broken and too often interrupted drafts give their reasons, and the last one a way on.
    await f.pool.query(`INSERT INTO report_jobs (scope,client_id,extension_id,period,id,setting_version,method,state,reason,attempts,halted,next_attempt_at)
      SELECT scope,client_id,extension_id,$1,gen.id::uuid,setting_version,gen.method,gen.state,gen.reason,gen.attempts,gen.halted::text[],clock_timestamp()+interval '1 hour' FROM report_jobs,
      (VALUES ($3,'bullets','pending','extensionReadFailed',2,'{}'),($4,'bullets','pending','extensionFailed',1,'{v1}'),($5,'ai','failed','rewriteLimit',0,'{}')) AS gen(id,method,state,reason,attempts,halted) WHERE report_jobs.id=$2`,
    [month + "-20", ids[0], ...Array.from({ length: 3 }, () => crypto.randomUUID())]);
    await open(month + "-20");
    await page.getByText(/^待っています：報告書の拡張機能が素材を読み取れません。\d+:\d+ごろに再試行します$/).waitFor();
    await page.getByText(/^止まっています：報告書の拡張機能が正しく動きません。.*拡張機能を更新すると再開します$/).waitFor();
    await page.getByText("10回で止めました", { exact: false }).waitFor();
    await shot("report-reasons");
    await button("今の内容で作り直す").press("Enter");
    await f.until(async () => (await f.jobs(clientA, month + "-20")).filter(job => job.generation?.progress === "waiting").length, count => count === 1);
    await page.getByText("端末を待っています").waitFor();
    await f.pool.query(`INSERT INTO report_jobs (scope,client_id,extension_id,period,id,setting_version,state,planned_at,attempts,reason) SELECT scope,client_id,extension_id,$1,gen_random_uuid(),setting_version,'planned',now(),1,'serverUnavailable' FROM report_jobs WHERE id=$2`, [month + "-21", ids[0]]);
    await open(month + "-20");
    await button("自動作成と文章を作る端末").press("Enter");
    await page.getByText("自動作成を始められない期間があります：サーバーの処理が途中で止まりました", { exact: false }).waitFor();
    await shot("report-automatic-problem");
  });
}
