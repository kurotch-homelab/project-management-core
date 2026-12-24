import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { foreground, holdResponse } from "../tests/foreground.mjs";
import { projectFixture } from "../tests/owner-project-fixture.mjs";
import { clientId, organization } from "../packages/core-server/test/owner-fixture.ts";
import { month, secondClient } from "../packages/core-server/test/extension-fixture.mjs";
import { day, other, reportFixture, target } from "../packages/core-server/test/report-fixture.mjs";

for (const [width, scheme, client, period, original] of [
  [375, "dark", clientId, day, "日報の作業"], [1280, "light", secondClient, month, "移管後の作業"],
]) {
  test(`Japanese owner reviews and downloads the saved Markdown at ${width}px in ${scheme} mode`, { timeout: 90_000 }, async t => {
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
    const owner = await fixture.session(width, scheme);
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
    await page.getByRole("link", { name: "クライアント別の拡張機能" }).press("Enter");
    const select = page.getByLabel("対象クライアント");
    if (await select.inputValue() !== client) {
      const [selected] = await Promise.all([
        page.waitForResponse(r => r.url() === fixture.origin + "/v1/extensions?clientId=" + client, { timeout: 8000 }),
        select.selectOption(client),
      ]);
      assert.equal(selected.status(), 200);
    }
    const [enabled] = await Promise.all([
      page.waitForResponse(r => r.url() === fixture.origin + "/v1/extensions/" + client + "/report-example" &&
        r.request().method() === "PUT", { timeout: 8000 }),
      page.getByRole("switch", { name: "作業報告", exact: true }).press("Space"),
    ]);
    assert.equal(enabled.status(), 204);
    if (period === day) {
      await page.getByLabel("報告の種類").selectOption("day");
      await page.getByLabel("報告の対象日").fill(period);
    }
    const endpoint = fixture.origin + (client === clientId ? target : other) + "/" + period;
    const [receipt] = await Promise.all([page.waitForResponse(r => r.url() === endpoint && r.request().method() === "POST", { timeout: 8000 }), press("下書きを作成")]);
    assert.equal(receipt.status(), 202);
    const { id } = await receipt.json();
    let committed = false;
    for (let i = 0; !committed && i < 100; i++) {
      committed = (await pool.query("SELECT 1 FROM report_originals WHERE job_id=$1", [id])).rowCount === 1;
      if (!committed) await delay(20);
    }
    assert.ok(committed);
    await press("下書きの履歴を更新");
    await press("原本 1 を確認・編集");
    const editor = page.getByRole("region", { name: "報告書の確認" });
    await editor.getByRole("heading", { name: new RegExp(client + ".*" + period + ".*原本 1") }).waitFor();
    const field = revision => page.getByLabel(`報告書本文（${revision} 版）`);
    assert.equal(await field(1).inputValue(), original);
    assert.ok(await button("Markdownを出力").isDisabled());
    const edited = "# 作業報告\n\n- " + original + "を確認\n";
    await field(1).fill(edited);
    assert.ok(await button("この版を承認").isDisabled());
    const reviewUrl = endpoint + "/" + id;
    let saves = 0;
    page.on("request", req => {
      if (req.url() === reviewUrl && req.method() === "POST" && req.postDataJSON().action === "save") saves++;
    });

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

    const held = await holdResponse(page, reviewUrl, "GET");
    try {
      await foreground(page, "focus");
      assert.equal(await held.captured, 200);
      assert.equal(await editor.getByRole("textbox").count(), 0);
      assert.equal(await button("Markdownを出力").count(), 0);
      assert.ok(!(await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage]))).includes(edited));
    } finally { await held.release(); }
    assert.equal(await field(1).inputValue(), edited);
    assert.equal(saves, 1);
    // Commit the edit, drop the receipt, then recover by reading its history.
    const loseReceipt = async route => {
      if (route.request().method() !== "POST") return route.fallback();
      assert.equal((await route.fetch()).status(), 204);
      await route.abort();
    };
    await page.route(endpoint + "/" + id, loseReceipt);
    await press("修正を保存");
    await page.getByText(/操作結果を確認できません。利用許可/).waitFor();
    await page.unroute(endpoint + "/" + id, loseReceipt);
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
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 8000 }), press("Markdownを出力")]);
    assert.equal(download.suggestedFilename(), `report-${period}-${id}-v1-r2.md`);
    assert.deepEqual(await readFile(await download.path()), Buffer.from(edited));
    await editor.locator("summary").press("Enter");
    const rows = editor.getByRole("listitem");
    assert.equal(await rows.count(), 2);
    assert.match(await rows.nth(0).innerText(), /本文 1 版（生成時の原本）.*未承認/s);
    assert.match(await rows.nth(1).innerText(), /本文 2 版（保存済みの修正）.*承認済み/s);
    assert.deepEqual(await rows.locator("p").allTextContents(), [original, edited]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const grants = reports.months;
    await field(2).fill("切り替え前の未保存本文");
    reports.months = () => [];
    await foreground(page, "focus");
    await field(2).waitFor({ state: "detached" });
    await page.getByRole("switch", { name: "作業報告" }).waitFor();
    assert.equal(await button("原本 1 を確認・編集").count(), 0);
    reports.months = grants;
    await foreground(page, "focus");
    await press("原本 1 を確認・編集");
    assert.equal(await field(2).inputValue(), edited);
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
    assert.equal(await editor.getByRole("textbox").count(), 0);
    assert.equal(await editor.getByText(edited, { exact: true }).count(), 0);
    assert.deepEqual(external, []);
  });
}
