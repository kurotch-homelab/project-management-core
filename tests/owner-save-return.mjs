import assert from "node:assert/strict";
import { foreground, holdResponse } from "./foreground.mjs";

export async function checkSaveReturn({ page, peer, origin, pool, upstream, clientId, view }) {
  const url = origin + "/v1/monthly-contracts";
  const month = "2025-12";
  const monthly = url + "?month=" + month;
  const read = await peer.request.get(monthly);
  const scope = read.headers()["contract-edit-scope"];
  const contract = { clientId, month, minimumSeconds: null, maximumSeconds: 590, version: 2 };
  for (const [version, maximumSeconds] of [[0, 589], [1, 590]]) {
    const setup = await peer.request.put(url, { headers: { Origin: origin, "Contract-Edit-Scope": scope },
      data: { ...contract, maximumSeconds, version } });
    assert.equal(setup.status(), 200);
  }
  const member = upstream.member;
  async function checkRows(version, maximum) {
    const saved = await pool.query(
      "SELECT member_id, version, maximum_seconds FROM monthly_contracts WHERE client_id = $1 AND month = $2", [clientId, month]);
    assert.deepEqual(saved.rows, [{ member_id: member, version: String(version), maximum_seconds: String(maximum) }]);
  }

  await page.goto(origin + (view === "work" ? "/?view=work" : "/"));
  const row = page.getByRole("button", { name: "復帰確認の" + (view === "work" ? "内訳" : "案件内訳"), exact: true });
  const edit = page.getByRole("button", { name: "月別契約を編集" }).and(page.locator(":enabled"));
  const editor = page.getByRole("dialog", { name: "復帰確認 · 2025-12 の契約編集" });
  const limit = editor.getByLabel("上限（時間）");
  const save = editor.getByRole("button", { name: "契約を保存" });
  const writes = [];
  const collect = req => { if (req.method() === "PUT" && req.url() === url) writes.push(req); };
  async function returnToEditor() {
    await peer.bringToFront();
    const [latest] = await Promise.all([
      page.waitForResponse(r => r.url() === monthly && r.request().method() === "GET"),
      page.bringToFront().then(() => foreground(page, "focus")),
    ]);
    assert.equal(latest.status(), 200);
    await latest.finished();
    await editor.getByText("最新の契約を確認中").waitFor({ state: "hidden" });
  }
  page.on("request", collect);
  try {
    await row.press("Enter");
    await edit.press("Enter");
    await editor.getByText("編集元の版 2", { exact: true }).waitFor();
    assert.equal(await limit.inputValue(), "0:09:50");
    await limit.fill("3:21:09");
    const held = await holdResponse(page, monthly, "GET");
    await save.press("Enter");
    assert.equal(await held.captured, 200);
    await returnToEditor();
    await held.release();
    await save.and(page.locator(":enabled")).waitFor();
    assert.equal(writes.length, 0);
    await checkRows(2, 590);
    assert.equal(await limit.inputValue(), "3:21:09");
    await editor.getByText("編集元の版 2", { exact: true }).waitFor();
    assert.ok(await editor.getByText(/契約は保存されていません/).isVisible(), "an interrupted save offers an explicit retry");

    const retry = await holdResponse(page, monthly, "GET");
    await save.press("Enter");
    assert.equal(await retry.captured, 200);
    await editor.locator("form").evaluate(form => form.requestSubmit());
    const accepted = page.waitForResponse(r => r.url() === url && r.request().method() === "PUT");
    await retry.release();
    assert.equal((await accepted).status(), 200);
    await editor.waitFor({ state: "detached" });
    assert.equal(writes.length, 1);
    assert.ok(await writes[0].headerValue("Contract-Edit-Scope") === scope);
    assert.deepEqual(writes[0].postDataJSON(), { ...contract, maximumSeconds: 12069 });
    await checkRows(3, 12069);

    await edit.press("Enter");
    await limit.fill("4:21:09");
    const previousMember = await holdResponse(page, monthly, "GET");
    await save.press("Enter");
    assert.equal(await previousMember.captured, 200);
    upstream.member = "00000000-0000-4000-8000-000000000098";
    await returnToEditor();
    await editor.waitFor({ state: "detached" });
    await previousMember.release();
    assert.equal(writes.length, 1);
    await checkRows(3, 12069);
  } finally {
    page.off("request", collect);
    upstream.member = member;
  }
}
