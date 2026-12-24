import assert from "node:assert/strict";
import { foreground, holdResponse } from "./foreground.mjs";

const path = "/v1/monthly-contracts";
const month = "2025-12";
const readPath = path + "?month=" + month;
const draft = "3:21:09";
const draftSeconds = 12069;

// Both tabs use the same owner session. Only the monthly contract table is taken
// offline, so settings, summary and project reads still reach the normal server.
export async function checkOwnerDraft({ page, peer, pool, origin, clientId, view }) {
  await page.goto(origin + (view === "work" ? "/?view=work&month=" + month : "/"));
  const row = page.getByRole("button", { name: "契約確認用の" + (view === "work" ? "内訳" : "案件内訳"), exact: true });
  const edit = page.getByRole("button", { name: "月別契約を編集" }).and(page.locator(":enabled"));
  const editor = page.getByRole("dialog", { name: "契約確認用 · 2025-12 の契約編集" });
  const limit = editor.getByRole("textbox", { name: "上限（時間）" });
  const save = editor.getByRole("button", { name: "契約を保存" });
  const retry = editor.getByRole("button", { name: "再試行" });
  const reload = editor.getByRole("button", { name: "最新版を読み直す" });
  const originalRead = await peer.request.get(origin + readPath);
  const originalScope = originalRead.headers()["contract-edit-scope"];
  assert.ok(originalScope);
  const peerLimit = view === "work" ? 590 : 591;

  async function peerWrite(maximumSeconds) {
    return peer.evaluate(async ({ clientId, maximumSeconds, path, readPath }) => {
      const read = await fetch(readPath);
      const { clients } = await read.json();
      const contract = clients.find(c => c.contract.clientId === clientId).contract;
      const saved = await fetch(path, { method: "PUT", headers: { "Content-Type": "application/json",
        "Contract-Edit-Scope": read.headers.get("Contract-Edit-Scope") }, body: JSON.stringify({ ...contract, maximumSeconds }) });
      if (!saved.ok) throw new Error("Peer update failed: " + saved.status);
      return (await saved.json()).version;
    }, { clientId, maximumSeconds, path, readPath });
  }
  async function savedRow(version, seconds) {
    const { rows } = await pool.query(
      "SELECT version, maximum_seconds FROM monthly_contracts WHERE client_id = $1 AND month = $2", [clientId, month]);
    assert.deepEqual(rows, [{ version: String(version), maximum_seconds: String(seconds) }]);
  }
  const offline = () => pool.query("ALTER TABLE monthly_contracts RENAME TO offline_contracts");
  const online = () => pool.query("ALTER TABLE offline_contracts RENAME TO monthly_contracts");
  async function monthlyResponse(action, expected) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + readPath && r.request().method() === "GET"), action(),
    ]);
    assert.equal(response.status(), expected);
    await response.finished();
  }
  async function returnFromPeer() {
    await page.bringToFront();
    await foreground(page, "focus");
  }
  async function assertDraft(version, expectedInput = draft) {
    await editor.getByText("編集元の版 " + version, { exact: true }).waitFor();
    assert.ok(await limit.inputValue() === expectedInput, "the original input is still in the editor");
  }
  async function submit(status, version, seconds = draftSeconds) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path && r.request().method() === "PUT"), save.press("Enter"),
    ]);
    assert.equal(response.status(), status);
    assert.ok(await response.request().headerValue("Contract-Edit-Scope") === originalScope, "uses the original edit scope");
    const body = response.request().postDataJSON();
    assert.deepEqual([body.clientId, body.month, body.version, body.maximumSeconds], [clientId, month, version, seconds]);
  }

  await row.waitFor();
  const initial = await peerWrite(589);
  assert.equal(initial, 1);
  await monthlyResponse(() => foreground(page, "focus"), 200);
  await row.press("Enter");
  await edit.press("Enter");
  await limit.fill(draft);
  await assertDraft(initial);
  // No other tab saves during this draft. Repeated reads may only change
  // availability; only this explicit save advances the version in PostgreSQL.
  await savedRow(initial, 589);
  await peer.bringToFront();
  await offline();
  await monthlyResponse(returnFromPeer, 503);
  await retry.waitFor();
  await assertDraft(initial);
  assert.ok(await save.isDisabled());
  await online();
  await monthlyResponse(() => retry.and(page.locator(":enabled")).press("Enter"), 200);
  await retry.waitFor({ state: "hidden" });
  await assertDraft(initial);
  await savedRow(initial, 589);
  await submit(200, initial);
  await editor.waitFor({ state: "detached" });
  const editVersion = initial + 1;
  await savedRow(editVersion, draftSeconds);
  await edit.press("Enter");
  // Use a distinct input from the value just saved.
  const competingDraft = "4:21:09";
  await limit.fill(competingDraft);
  await peer.bringToFront();
  const updated = await peerWrite(peerLimit);
  assert.equal(updated, editVersion + 1);
  await savedRow(updated, peerLimit);
  const settings = await peer.request.get(origin + "/v1/settings");
  const responses = [];
  const track = response => responses.push([new URL(response.url()).pathname, response.status()]);
  page.on("response", track);
  await offline();
  await monthlyResponse(returnFromPeer, 503);
  page.off("response", track);
  for (const endpoint of ["/v1/settings", "/v1/time-summary", "/v1/projects"]) {
    assert.ok(responses.some(([url, status]) => url === endpoint && status === 200), endpoint);
  }
  const current = await peer.request.get(origin + "/v1/settings");
  assert.ok(current.headers().etag === settings.headers().etag);
  await retry.waitFor();
  await assertDraft(editVersion, competingDraft);
  assert.ok(await save.isDisabled());
  assert.equal(await page.locator(".work-metrics, .home-client, .work-client").count(), 0);
  assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth &&
    el.getBoundingClientRect().right <= innerWidth), "the error and inputs fit the viewport");
  await monthlyResponse(() => retry.and(page.locator(":enabled")).press("Enter"), 503);
  await assertDraft(editVersion, competingDraft);
  assert.ok(await save.isDisabled());
  await online();
  const held = await holdResponse(page, origin + readPath, "GET");
  await retry.and(page.locator(":enabled")).press("Enter");
  assert.equal(await held.captured, 200);
  assert.ok(await save.isDisabled());
  await held.release();
  await retry.waitFor({ state: "hidden" });
  await assertDraft(editVersion, competingDraft);
  assert.ok(await editor.evaluate(el => el.contains(document.activeElement)), "focus stays in the editor after retry");
  // A 409 alone does not establish that we are still editing the same member.
  // Temporarily lose the follow-up read, then confirm the conflict without a PUT.
  const conflictResponse = await holdResponse(page, origin + path, "PUT");
  await submit(409, editVersion, 15669);
  assert.equal(await conflictResponse.captured, 409);
  await offline();
  await conflictResponse.release();
  await retry.waitFor();
  await assertDraft(editVersion, competingDraft);
  assert.ok(await save.isDisabled());
  await online();
  await retry.and(page.locator(":enabled")).press("Enter");
  await editor.getByText("契約の版が競合しました").waitFor();
  await savedRow(updated, peerLimit);
  await offline();
  await monthlyResponse(() => reload.press("Enter"), 503);
  await retry.waitFor();
  await assertDraft(editVersion, competingDraft);
  assert.ok(await save.isDisabled());
  await online();
  await monthlyResponse(() => retry.and(page.locator(":enabled")).press("Enter"), 200);
  await retry.waitFor({ state: "hidden" });
  await assertDraft(editVersion, competingDraft);
  assert.ok(await save.isDisabled());
  await reload.press("Enter");
  await editor.waitFor({ state: "detached" });
  await edit.press("Enter");
  await editor.getByText("編集元の版 " + updated, { exact: true }).waitFor();
  assert.equal(await limit.inputValue(), view === "work" ? "0:09:50" : "0:09:51");

  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.ok(await row.evaluate(el => el === document.activeElement), "returns to the selected client");
}
