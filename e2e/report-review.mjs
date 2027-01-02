import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chooseOption, headingFocused, openPage } from "../tests/controls.mjs";
import { foreground, holdResponse } from "../tests/foreground.mjs";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { month, secondClient } from "../packages/core-server/test/extension-fixture.mjs";
import { day, other, reportFixture, target, withDeadline } from "../packages/core-server/test/report-fixture.mjs";

for (const [width, scheme, client, period, original] of [
  [375, "dark", clientId, day, "日報の作業"], [1280, "light", secondClient, month, "移管後の作業"],
]) {
  test(`Japanese owner reviews and downloads the saved Markdown at ${width}px in ${scheme} mode`, { timeout: 90_000 }, async t => {
    let phase = "生成の準備";
    t.signal.addEventListener("abort", () => { if (phase) t.diagnostic(phase); }, { once: true });
    const { pool, url, reports, config, history, clients } = await reportFixture(t);
    const fixture = await projectFixture(t, config, url);
    clients(fixture.upstream);
    const allowed = new Set([fixture.origin, fixture.issuer]);
    const external = [];
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (input, init) => {
      if (!allowed.has(new URL(input instanceof Request ? input.url : input).origin)) {
        external.push("server");
        throw new Error("Unexpected network destination");
      }
      return fetch(input, init);
    });
    const owner = await withDeadline(fixture.session(width, scheme), "Report owner did not finish signing in");
    t.after(() => owner.context.close());
    // The fixture already blocks other origins. Observe the requests on that same browser context.
    owner.context.on("request", req => {
      if (!allowed.has(new URL(req.url()).origin)) external.push("browser");
    });
    await owner.select(organization);
    await history((await (await owner.get("/v1/projects")).json()).scope);
    const page = owner.settings;
    const button = name => page.getByRole("button", { name, exact: true });
    const press = name => page.getByRole("button", { name, exact: true, disabled: false }).press("Enter");
    await openPage(page, "クライアント別の拡張機能");
    const select = page.getByLabel("対象クライアント");
    if (client === secondClient) {
      const [selected] = await Promise.all([
        page.waitForResponse(r => r.url() === fixture.origin + "/v1/extensions?clientId=" + client, { timeout: 8000 }),
        // Both companies share one name, so the choice is by position.
        select.press("Enter").then(() => page.getByRole("option").nth(1).click()),
      ]);
      assert.equal(selected.status(), 200);
    }
    phase = "会社別の有効設定";
    const [enabled] = await Promise.all([
      page.waitForResponse(r => r.url() === fixture.origin + "/v1/extensions/" + client + "/report-example" &&
        r.request().method() === "PUT", { timeout: 8000 }),
      page.getByRole("switch", { name: "作業報告", exact: true }).press("Space"),
    ]);
    assert.equal(enabled.status(), 204);
    await page.getByRole("link", { name: "報告書の下書きを開く" }).press("Enter");
    await headingFocused(page, "報告書の下書き");
    if (period === day) {
      await chooseOption(page.getByLabel("報告の種類"), "日報");
      await page.getByRole("textbox", { name: "報告の対象日" }).fill(period);
    }
    const endpoint = fixture.origin + (client === clientId ? target : other) + "/" + period;
    phase = "生成依頼の受付";
    const [receipt] = await Promise.all([page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST", { timeout: 8000 }), press("下書きを作成")]);
    assert.equal(receipt.status(), 202);
    const { id } = receipt.request().postDataJSON();
    let committed = false;
    for (let i = 0; !committed && i < 100; i++) {
      committed = (await pool.query("SELECT 1 FROM report_originals WHERE job_id=$1", [id])).rowCount === 1;
      if (!committed) await delay(20);
    }
    assert.ok(committed);
    await press("下書きの履歴を更新");
    phase = "原本の取得";
    // The version that was just created opens without another step.
    const editor = page.getByRole("region", { name: "報告書の確認" });
    await editor.getByRole("heading", { name: new RegExp(client + ".*" + period + ".*原本 1") }).waitFor();
    const field = revision => page.getByLabel(`報告書本文（${revision} 版）`);
    assert.equal(await field(1).inputValue(), original);
    assert.ok(await button("Markdownを出力").isDisabled());
    const marker = "編集欄だけの確認語";
    const edited = "# 作業報告\n\n- " + original + "を確認\n" + marker + "\n";
    await field(1).fill(edited);
    assert.ok(await button("この版を承認").isDisabled());
    const reviewUrl = endpoint + "/" + id;
    let saves = 0;
    page.on("request", req => {
      if (req.url() === reviewUrl && req.method() === "POST" && req.postDataJSON().action === "saveTexts") saves++;
    });

    phase = "保存前の切断からの復元";
    // Disconnect before delivery. A read can restore this edit only against the same saved base.
    await page.route(reviewUrl, route => route.abort("failed"), { times: 1 });
    await press("修正を保存");
    await page.getByText(/操作結果を確認できません。利用許可/).waitFor();
    assert.equal(await editor.getByRole("textbox").count(), 0);
    await press("本文と履歴を再取得");
    assert.equal(await field(1).inputValue(), edited);
    await page.getByText(/未保存の修正を復元/).waitFor();
    assert.ok(await button("この版を承認").isDisabled());
    assert.ok(await button("Markdownを出力").isDisabled());

    phase = "タブ復帰後の再取得";
    const held = await holdResponse(page, reviewUrl, "GET");
    try {
      await foreground(page, "focus");
      assert.equal(await held.captured, 200);
      assert.equal(await editor.getByRole("textbox").count(), 0);
      assert.equal(await button("Markdownを出力").count(), 0);
      const storage = await page.evaluate(marker => {
        const containsMarker = () => JSON.stringify([history.state, localStorage, sessionStorage]).includes(marker);
        const before = containsMarker();
        const state = history.state;
        const key = crypto.randomUUID();
        const probes = [];
        try {
          history.replaceState({ ...state, [key]: marker }, "");
          probes.push(containsMarker());
          history.replaceState(state, "");
          for (const store of [localStorage, sessionStorage]) {
            store.setItem(key, marker);
            probes.push(containsMarker());
            store.removeItem(key);
          }
        } finally {
          history.replaceState(state, "");
          localStorage.removeItem(key);
          sessionStorage.removeItem(key);
        }
        return { before, probes, after: containsMarker() };
      }, marker);
      assert.deepEqual(storage, { before: false, probes: [true, true, true], after: false });
    } finally { await held.release(); }
    assert.equal(await field(1).inputValue(), edited);
    assert.equal(saves, 1);
    phase = "保存後の応答消失からの復元";
    // Commit the edit, drop the receipt, then recover by reading its history.
    let saveStatus;
    const loseReceipt = async route => {
      if (route.request().method() !== "POST") return route.fallback();
      try { saveStatus = (await route.fetch({ timeout: 8000 })).status(); }
      finally { await route.abort(); }
    };
    await page.route(endpoint + "/" + id, loseReceipt);
    await press("修正を保存");
    await page.getByText(/操作結果を確認できません。利用許可/).waitFor();
    await page.unroute(endpoint + "/" + id, loseReceipt);
    assert.equal(saveStatus, 204);
    await press("本文と履歴を再取得");
    assert.equal(await field(2).inputValue(), edited);
    await page.getByText("修正は本文 2 版に保存されています。").waitFor();
    assert.equal(saves, 2);
    await press("この版を承認");
    await page.getByText("本文 2 版　承認済み", { exact: true }).waitFor();
    await field(2).fill(edited + "未保存");
    assert.ok(await button("Markdownを出力").isDisabled());
    assert.ok(await button("この版を承認").isDisabled());
    await field(2).fill(edited);
    phase = "Markdownファイルの取得";
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 8000 }), press("Markdownを出力")]);
    assert.equal(download.suggestedFilename(), `report-${period}-${id}-v1-r2.md`);
    const file = await withDeadline(download.path(), "Markdown download did not finish");
    assert.deepEqual(await readFile(file), Buffer.from(edited));
    await editor.locator("summary").press("Enter");
    const rows = editor.getByRole("listitem");
    assert.equal(await rows.count(), 2);
    assert.match(await rows.nth(0).innerText(), /本文 1 版（生成時の原本）.*未承認/s);
    assert.match(await rows.nth(1).innerText(), /本文 2 版（保存済みの修正）.*承認済み/s);
    assert.deepEqual(await rows.locator("p").allTextContents(), [original, edited]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    phase = "権限変更後の再確認";
    const grants = reports.months;
    await field(2).fill("切り替え前の未保存本文");
    reports.months = () => [];
    await foreground(page, "focus");
    await field(2).waitFor({ state: "detached" });
    await page.getByText("報告書を作成できる月がありません。").waitFor();
    assert.equal(await button("原本 1 を確認・編集").count(), 0);
    reports.months = grants;
    await foreground(page, "focus");
    // The draft that was open opens again. What was not saved is kept apart from it.
    assert.equal(await field(2).inputValue(), edited);
    const refused = page.getByLabel(new RegExp(period + "　原本 1$"));
    assert.equal(await refused.inputValue(), "切り替え前の未保存本文");
    await press("この文を破棄");
    assert.equal(saves, 2);
    if (period === day) {
      // A saved revision in another view supersedes the edit that was open here.
      await field(2).fill("破棄する修正");
      const directory = await owner.get("/v1/extensions?clientId=" + client);
      const headers = { Origin: fixture.origin, "Extension-View-Scope": directory.headers()["extension-view-scope"], "Extension-Setting-Version": "1" };
      const peer = data => owner.context.request.post(reviewUrl, { data, headers, timeout: 8000 });
      assert.equal((await peer({ action: "save", revision: 2, approved: true, body: "別の画面で保存した本文" })).status(), 204);
      await foreground(page, "focus");
      assert.equal(await field(3).inputValue(), "別の画面で保存した本文");
      assert.ok(await button("Markdownを出力").isDisabled());
      await press("この版を承認");
      await page.getByText("本文 3 版　承認済み", { exact: true }).waitFor();
    }
    reports.months = () => [];
    await press("Markdownを出力");
    await page.getByText(/報告書を表示できません。設定と利用許可/).waitFor();
    assert.equal(await page.getByText(original, { exact: true }).count(), 0);
    assert.equal(await button("原本 1 を確認・編集").count(), 0);
    assert.equal(await editor.getByRole("textbox").count(), 0);
    assert.equal(await editor.getByText(edited, { exact: true }).count(), 0);
    assert.deepEqual(external, []);
    phase = "";
  });
}
