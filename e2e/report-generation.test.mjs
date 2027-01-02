import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { serveStatic } from "@hono/node-server/serve-static";
import { chromium } from "playwright-core";
import { chooseOption } from "../tests/controls.mjs";
import { at, clientA, clientB, day, generationFixture, hash, material, month, projectA, projectB, report } from "../packages/core-server/test/generation-fixture.mjs";

function serve(app) {
  app.get("/", serveStatic({ root: "apps/web/dist", path: "index.html" }));
  app.get("/assets/*", serveStatic({ root: "apps/web/dist" }));
  return app;
}

for (const [width, colorScheme] of [[375, "dark"], [1280, "light"]]) test(`a device writes the draft while the owner watches, at ${width}px (${colorScheme})`, { timeout: 90_000 }, async t => {
  const f = await generationFixture(t, { serve });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme, viewport: { width, height: 900 }, locale: "ja-JP", reducedMotion: "reduce" });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", error => problems.push(error.message));
  // SCREENSHOTS names a directory for a look at the page. The data is synthetic.
  const shot = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name);
    if (!process.env.SCREENSHOTS) return;
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(process.env.SCREENSHOTS, `${name}-${width}-${colorScheme}.png`), fullPage: !name.endsWith("delete") });
  };
  const button = (name, exact = true) => page.getByRole("button", { name, exact, disabled: false });
  await page.goto(f.origin + "/?view=settings");
  await button("ログイン").press("Enter");
  await page.getByLabel("組織", { exact: true }).waitFor();
  async function open(client, period) {
    await page.goto(f.origin + "/?view=report-drafts&client=" + client);
    await chooseOption(page.getByLabel("報告の種類"), period.length === 7 ? "月報" : "日報");
    await page.getByLabel("報告の対象月").press("Enter");
    await page.getByRole("option", { name: month }).click();
    if (period.length === 10) await page.getByRole("textbox", { name: "報告の対象日" }).fill(period);
  }

  // Nobody writes yet: the page says how to start, and bullets are all there is.
  await open(clientA, day);
  await button("下書きを作成").waitFor();
  assert.equal(await button("箇条書きで作成").count(), 0);
  await page.getByText("素材はまだありません。", { exact: false }).waitFor();
  await button("自動作成と文章を作る端末").press("Enter");
  await page.getByText("「このPCで報告書の文章を作る」をオンに", { exact: false }).waitFor();

  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await f.assign("app-b", projectB);
  await pc.materials(material("r1", "一覧の並び順を直してください <img src=x onerror=alert(1)>"), material("r2", "並び順を直し、試験を追加しました", { kind: "reply", at: at(day, "10:20") }),
    material("c1", "一覧を新しい順に並べる", { kind: "commit", session: hash("app-a"), at: at(day, "10:30") }), material("r3", "B社の帳票", { workspace: "app-b" }),
    material("r4", "未割り当ての相談", { workspace: "とても長い名前の作業場所".repeat(6) }));
  assert.equal(await pc.claim(), null);

  await open(clientA, day);
  await button("箇条書きで作成").waitFor();
  await button("下書きを作成").press("Enter");
  await page.getByText("端末を待っています").waitFor();
  const run = await pc.claim();
  await page.getByText(`端末 ${pc.number} で文章を作成中（Claude）`).waitFor();
  await page.getByText("素材 3 件").waitFor();
  await page.getByText("1 件（案件の割り当てがない）", { exact: false }).waitFor();
  await shot("report-generating");
  assert.equal(await pc.result(run, { text: report(`# ${day} 日報\n\n## 架空の案件\n- 完了：一覧を新しい順に並べた\n- 次回：<b>画面</b>での確認`) }), 204);
  // The finished draft opens by itself, as plain text in the editor.
  const body = page.getByLabel("報告書本文（1 版）");
  await body.waitFor();
  assert.ok((await body.inputValue()).includes("<b>画面</b>での確認"));
  await page.getByText("Claude で作成").waitFor();
  await button("元の素材を見る").press("Enter");
  const evidence = page.getByRole("region", { name: "元の素材" });
  await evidence.getByText("onerror=alert(1)", { exact: false }).waitFor();
  assert.deepEqual([await evidence.getByRole("listitem").count(), await evidence.locator("img").count()], [3, 0]);
  assert.ok(!(await page.getByRole("main").innerText()).includes("B社の帳票"));
  await shot("report-finished");
  await page.evaluate(() => scrollTo(0, 0));
  // The workspace turns out to belong to the other company. The draft stays, with a warning and a question before approval.
  await f.assign("app-a", projectB);
  await button("下書きの履歴を更新").press("Enter");
  await page.getByText("作成後に割り当てが変わりました。内容を確認して作り直してください。").waitFor();
  await button("元の素材を見る").press("Enter");
  await evidence.getByText("3 件は、割り当てが変わったため表示しません。").waitFor();
  assert.equal(await evidence.getByRole("listitem").count(), 0);
  await body.waitFor();
  await shot("report-moved");
  await button("この版を承認").press("Enter");
  const doubt = page.getByRole("dialog", { name: "割り当てが変わった下書きを承認しますか" });
  await doubt.waitFor();
  await shot("report-moved-delete");
  await doubt.getByRole("button", { name: "やめる" }).press("Enter");
  await page.getByText("本文 1 版　未承認", { exact: true }).waitFor();
  await button("この版を承認").press("Enter");
  await doubt.getByRole("button", { name: "確認したので承認" }).press("Enter");
  await page.getByText("本文 1 版　承認済み", { exact: true }).waitFor();
  await f.assign("app-a", projectA);
  await button("下書きの履歴を更新").press("Enter");
  await page.getByText("作成後に割り当てが変わりました。内容を確認して作り直してください。").waitFor({ state: "detached" });
  await body.waitFor();
  await body.fill("本人の修正");

  // Another attempt asks about the unsaved text first, then fails with a reason.
  await button("新しい版を作成").press("Enter");
  await page.getByRole("dialog", { name: "保存していない変更があります" }).getByRole("button", { name: "破棄して移動" }).press("Enter");
  await page.getByText("端末を待っています").waitFor();
  for (let n = 0; n < 2; n++) assert.equal(await pc.result(await pc.claim(), { error: "notSignedIn" }), 204);
  await page.getByText("作成に失敗しました：端末の AI にログインしていません").waitFor();

  // Not waiting for the device turns the same request into bullets.
  f.upstream.entries = [{ id: "00000000-0000-4000-8000-000000000901", project_id: projectA, type: "work", billable: true,
    start: at(day, "10:00"), end: at(day, "11:00"), description: "箇条書きの素材" }];
  await button("新しい版を作成").press("Enter");
  await button("箇条書きで作る").press("Enter");
  await page.getByLabel("報告書本文（1 版）").waitFor({ timeout: 15_000 });
  assert.equal(await page.getByLabel("報告書本文（1 版）").inputValue(), `${day} 日報\n・箇条書きの素材`);
  await button("新しい版を作成").press("Enter");
  await button("作成を取り消す").press("Enter");
  await page.getByText("取り消しました").waitFor();
  await shot("report-failed");

  // Settings and materials, with the keyboard alone.
  await button("自動作成と文章を作る端末").press("Enter");
  await page.getByText(`端末 ${pc.number}　机のPC`, { exact: false }).waitFor();
  const automatic = page.getByRole("switch", { name: /自動で作成/ });
  assert.equal(await automatic.isChecked(), true);
  await automatic.press("Space");
  await page.getByText("設定を保存しました。").waitFor();
  assert.equal(await automatic.isChecked(), false);
  await chooseOption(page.getByLabel("優先するAI"), "Codex");
  await page.waitForFunction(() => document.querySelector("main").innerText.includes("設定を保存しました。"));
  await shot("report-settings");
  await button("app-b の素材を消す").press("Enter");
  const question = page.getByRole("dialog", { name: "素材を消しますか" });
  await question.waitFor();
  await shot("report-delete");
  await page.keyboard.press("Escape");
  await question.waitFor({ state: "hidden" });
  await button("app-b の素材を消す").press("Enter");
  await question.getByRole("button", { name: "消す", exact: true }).press("Enter");
  await page.getByText("「app-b」の素材 1 件を消しました。").waitFor();
  assert.equal((await f.pool.query("SELECT 1 FROM report_materials WHERE workspace='app-b' AND text IS NOT NULL")).rowCount, 0);
  const { rows: [saved] } = await f.pool.query("SELECT a.enabled,p.provider FROM report_automation a, report_preferences p");
  assert.deepEqual(saved, { enabled: false, provider: "codex" });

  // The other company has its own page and none of this.
  await open(clientB, day);
  await button("下書きを作成").waitFor();
  assert.equal(await page.getByRole("button", { name: /^原本/ }).count(), 0);
  assert.deepEqual(problems, []);
});

for (const [width, colorScheme] of [[375, "dark"], [1280, "light"]]) test(`evidence starts over when an assignment changes between pages, at ${width}px (${colorScheme})`, { timeout: 90_000 }, async t => {
  const f = await generationFixture(t, { serve });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true, colorScheme, viewport: { width, height: 900 }, locale: "ja-JP", reducedMotion: "reduce" });
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await f.assign("app-b", projectA);
  const minute = n => `${10 + Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
  await pc.materials(material("first", "移る会社の記録", { workspace: "app-b", at: at(day, "09:30") }), ...Array.from({ length: 119 }, (_, n) => material("n" + n, `作業${n}番`, { at: at(day, minute(n)) })).slice(0, 99));
  await pc.materials(...Array.from({ length: 20 }, (_, n) => material("m" + n, `午後の作業${n}番`, { at: at(day, "15:" + (10 + n)) })));
  await f.draft(clientA, day);
  assert.equal(await pc.result(await pc.claim(), { text: report("日報") }), 204);
  await page.goto(f.origin + "/?view=settings");
  await page.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
  await page.getByLabel("組織", { exact: true }).waitFor();
  await page.goto(f.origin + "/?view=report-drafts&client=" + clientA);
  await chooseOption(page.getByLabel("報告の種類"), "日報");
  await page.getByLabel("報告の対象月").press("Enter");
  await page.getByRole("option", { name: month }).click();
  await page.getByRole("textbox", { name: "報告の対象日" }).fill(day);
  await page.getByRole("button", { name: "元の素材を見る" }).press("Enter");
  const evidence = page.getByRole("region", { name: "元の素材" });
  const items = evidence.getByRole("listitem"), more = evidence.getByRole("button", { name: "さらに表示" });
  const focused = () => page.evaluate(() => document.activeElement.textContent);
  await evidence.getByText("120件のうち50件を表示中").waitFor();
  // An ordinary next page keeps the first and puts the focus on what is new.
  await more.press("Enter");
  await evidence.getByText("120件のうち100件を表示中").waitFor();
  assert.match(await focused(), /作業49番$/);
  await evidence.getByText("移る会社の記録").waitFor();
  await f.assign("app-b", projectB);
  await more.press("Enter");
  await evidence.getByText("119件のうち50件を表示中").waitFor();
  assert.equal(await evidence.getByText("移る会社の記録").count(), 0);
  assert.ok(!(await page.getByRole("main").innerText()).includes("移る会社の記録"));
  assert.equal(await items.count(), 50);
  await evidence.getByText("1 件は、割り当てが変わったため表示しません。").waitFor();
  const notice = evidence.getByRole("status").filter({ hasText: "割り当てか素材が変わったため、最初から読み直しました。" });
  await notice.waitFor();
  assert.equal(await focused(), "割り当てか素材が変わったため、最初から読み直しました。");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.SCREENSHOTS) await page.screenshot({ path: join(process.env.SCREENSHOTS, `report-evidence-restarted-${width}-${colorScheme}.png`) });
  // The line above the evidence follows without a reload.
  await page.getByText("作業場所：app-a", { exact: true }).waitFor();
  // Deleting counts as a change too.
  await evidence.getByText("作業0番", { exact: true }).waitFor();
  assert.equal((await f.request("/v1/report-materials/delete", "POST", { workspace: "app-a" })).status, 200);
  await more.press("Enter");
  await evidence.getByText("この素材は消去済みです。").first().waitFor();
  assert.equal(await evidence.getByText(/^作業\d+番$/).count(), 0);
  assert.equal(await focused(), "割り当てか素材が変わったため、最初から読み直しました。");
  // Nothing that was shown stays when the next answer does not come.
  await page.route("**/materials?*", route => route.abort("failed"));
  await more.press("Enter");
  await evidence.getByText("元の素材を取得できません。").waitFor();
  assert.equal(await items.count(), 0);
});
