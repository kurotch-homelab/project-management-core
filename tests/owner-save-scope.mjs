import assert from "node:assert/strict";
import { foreground, holdResponse } from "./foreground.mjs";

export async function checkOwnerSaveScope({ page, pool, upstream, origin, clientId, view }) {
  const contracts = origin + "/v1/monthly-contracts";
  const month = "2025-12";
  const url = contracts + "?month=" + month;
  const header = "contract-edit-scope";
  const original = upstream.member;
  const other = "00000000-0000-4000-8000-000000000099";
  const read = await page.request.get(url);
  const scope = read.headers()[header];
  const initial = { clientId, month, minimumSeconds: null, maximumSeconds: 589, version: 0 };
  assert.equal((await page.request.put(contracts, { headers: { Origin: origin, [header]: scope }, data: initial })).status(), 200);
  await page.goto(origin + (view === "work" ? "/?view=work" : "/"));
  const row = page.getByRole("button", { name: "保存先確認の" + (view === "work" ? "内訳" : "案件内訳"), exact: true });
  const editor = page.getByRole("dialog", { name: "保存先確認 · 2025-12 の契約編集" });
  const limit = editor.getByLabel("上限（時間）");
  const save = editor.getByRole("button", { name: "契約を保存" });
  const draft = "3:21:09";
  async function open(version) {
    await row.press("Enter");
    await page.getByRole("button", { name: "月別契約を編集" }).and(page.locator(":enabled")).press("Enter");
    await editor.getByText("編集元の版 " + version, { exact: true }).waitFor();
    assert.equal(await limit.inputValue(), version === 0 ? "" : "0:09:49");
    await limit.fill(draft);
  }
  async function discarded() {
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    await row.waitFor();
    assert.ok(await page.locator("input").evaluateAll((els, value) => els.every(el => el.value !== value), draft));
  }
  const writes = [];
  const collect = req => { if (req.method() === "PUT" && req.url() === contracts) writes.push(req); };
  page.on("request", collect);
  async function unchangedRows() {
    const result = await pool.query(
      "SELECT member_id, version, maximum_seconds FROM monthly_contracts WHERE client_id = $1 AND month = $2", [clientId, month]);
    assert.deepEqual(result.rows, [{ member_id: original, version: "1", maximum_seconds: "589" }]);
  }

  try {
    await open(1);
    // Switch membership without focus, visibility, storage or settings events.
    upstream.member = other;
    await save.press("Enter");
    await page.waitForFunction(() => !document.querySelector("dialog[open]") ||
      document.querySelector("dialog form")?.textContent.includes("契約の版が競合しました"));
    assert.equal(writes.length, 0, "a changed member must not receive a PUT");
    await discarded();
    await unchangedRows();
    await open(0);
    upstream.member = original;
    await save.press("Enter");
    await discarded();
    assert.equal(writes.length, 0);
    await unchangedRows();

    await open(1);
    // A temporary failure during the save check cannot send a write.
    await pool.query("ALTER TABLE monthly_contracts RENAME TO offline_contracts");
    await save.press("Enter");
    const retry = editor.getByRole("button", { name: "再試行" });
    await retry.waitFor();
    assert.ok(await save.isDisabled());
    assert.ok(await limit.inputValue() === draft);
    assert.equal(writes.length, 0);
    await pool.query("ALTER TABLE offline_contracts RENAME TO monthly_contracts");
    await retry.press("Enter");
    await retry.waitFor({ state: "hidden" });

    // The GET is already complete on the server when membership changes. The
    // original token reaches the PUT, whose 409 must trigger a new scope read.
    const held = await holdResponse(page, url, "GET");
    await save.press("Enter");
    assert.equal(await held.captured, 200);
    assert.ok(await save.isDisabled());
    await editor.locator("form").evaluate(form => form.requestSubmit());
    assert.equal(writes.length, 0);
    upstream.member = other;
    const rejected = page.waitForResponse(r => r.request().method() === "PUT" && r.url() === contracts);
    await held.release();
    assert.equal((await rejected).status(), 409);
    await discarded();
    assert.equal(writes.length, 1);
    assert.ok(await writes[0].headerValue(header) === scope, "uses the original scope");
    assert.deepEqual(writes[0].postDataJSON(), { ...initial, maximumSeconds: 12069, version: 1 });
    await unchangedRows();

    // Deliver an earlier 409 after the new member has already opened a draft.
    upstream.member = original;
    await page.reload();
    await open(1);
    const next = { ...initial, maximumSeconds: 590, version: 1 };
    assert.equal((await page.request.put(contracts, { headers: { Origin: origin, [header]: scope }, data: next })).status(), 200);
    const late = await holdResponse(page, contracts, "PUT");
    await save.press("Enter");
    assert.equal(await late.captured, 409);
    upstream.member = other;
    await foreground(page, "focus");
    await discarded();
    await open(0);
    await limit.fill("1:00:01");
    await late.release();
    assert.equal(await limit.inputValue(), "1:00:01");
    await editor.getByText("編集元の版 0", { exact: true }).waitFor();
    assert.ok(await save.isEnabled());
    assert.equal(writes.length, 2);
    const final = await pool.query(
      "SELECT member_id, version, maximum_seconds FROM monthly_contracts WHERE client_id = $1 AND month = $2", [clientId, month]);
    assert.deepEqual(final.rows, [{ member_id: original, version: "2", maximum_seconds: "590" }]);
  } finally {
    upstream.member = original;
    page.off("request", collect);
  }
}
