import assert from "node:assert/strict";
import { foreground, holdResponse } from "./foreground.mjs";

export async function checkMonthRefresh({ page, origin, pool, upstream, projectId, clientId, view }) {
  const monthUrl = origin + "/v1/monthly-contracts?month=2025-12";
  const entries = upstream.entries;
  const entry = { ...entries[0], project_id: projectId, billable: true, type: "work",
    start: "2025-12-23T01:00:00Z", end: "2025-12-23T01:00:24Z" };
  async function currentTotals() {
    const read = await page.request.get(monthUrl);
    const { clients } = await read.json();
    const row = clients.find(item => item.contract.clientId === clientId);
    return [row.actual.seconds, row.forecast.seconds, row.remainingToMaximumSeconds];
  }
  const home = view === "home";
  const row = page.getByRole("button", { name: "取引先サンプルの" + (home ? "案件内訳" : "内訳") });
  const metrics = page.locator(".work-metrics, .home-client-values, .home-client-remaining");
  const detail = page.getByRole("dialog", { name: "取引先サンプル · 2025-12 の内訳" });
  const editor = page.getByRole("dialog", { name: "取引先サンプル · 2025-12 の契約編集" });
  const floor = editor.getByLabel("下限（時間）");
  const save = editor.getByRole("button", { name: "契約を保存" });
  const retry = editor.getByRole("button", { name: "再試行" });
  async function draftIsOpen() {
    assert.equal(await floor.inputValue(), "0:00:01");
    await editor.getByText("編集元の版 1", { exact: true }).waitFor();
  }
  try {
    upstream.entries = [entry];
    await page.goto(origin + (home ? "/" : "/?view=work"));
    await row.press("Enter");
    assert.match(await detail.locator(".work-metrics dd").first().innerText(), /24秒/);
    const before = await currentTotals();
    assert.deepEqual(before, [24, 216, 7176]);
    await detail.getByRole("button", { name: "月別契約を編集" }).press("Enter");
    await floor.fill("0:00:01");
    upstream.entries = [entry, { ...entry, id: entries[1].id, start: "2025-12-23T02:00:00Z", end: "2025-12-23T02:00:04Z" }];
    const after = await currentTotals();
    // One completed day supplies the daily estimate for the eight remaining days.
    assert.deepEqual(after, [28, 252, 7172]);
    const held = await holdResponse(page, monthUrl, "GET");
    await foreground(page, "focus");
    assert.equal(await held.captured, 200);
    if (home) await page.locator('button[aria-label="今月の実績 28秒"]').waitFor();
    assert.equal(await metrics.count(), 0, "monthly actual, forecast and remaining limits are hidden until the read completes");
    await page.getByText(home ? "月別契約を読み込み中" : "稼働一覧を読み込み中", { exact: true }).waitFor();
    await draftIsOpen();
    assert.ok(await save.isDisabled());
    assert.ok(await floor.evaluate(el => el === document.activeElement), "focused draft input survives the pending read");
    await held.release();
    await editor.getByText("最新の契約を確認中").waitFor({ state: "detached" });
    await draftIsOpen();
    assert.ok(await floor.evaluate(el => el === document.activeElement));
    const totals = page.locator("dialog .work-metrics dd");
    async function updatedMetrics() {
      const actual = await totals.first().innerText();
      assert.match(actual, /28秒/);
      assert.match(actual, /上限まで 1h59分32秒/);
      assert.equal(await totals.nth(1).innerText(), "4分12秒");
    }
    await updatedMetrics();

    await pool.query("ALTER TABLE monthly_contracts RENAME TO offline_contracts");
    await foreground(page, "focus");
    await retry.waitFor();
    assert.equal(await metrics.count(), 0);
    await draftIsOpen();
    assert.ok(await save.isDisabled());
    await pool.query("ALTER TABLE offline_contracts RENAME TO monthly_contracts");
    await retry.press("Enter");
    await retry.waitFor({ state: "hidden" });
    await draftIsOpen();
    await updatedMetrics();
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "detached" });
    assert.ok(await row.evaluate(el => el === document.activeElement));
  } finally {
    upstream.entries = entries;
  }
}
