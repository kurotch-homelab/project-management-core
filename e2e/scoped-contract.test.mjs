import assert from "node:assert/strict";
import test from "node:test";
import { button, dialog } from "../tests/work-contracts.mjs";
import { colorScheme, startDemo, width } from "./http-demo.fixture.mjs";

test(`a version-zero draft keeps its original edit scope at ${width}px (${colorScheme})`, { timeout: 45_000 }, async t => {
  const { context, origin, holdRead } = await startDemo(t);
  const page = await context.newPage();
  const contracts = origin + "/v1/monthly-contracts";
  const january = contracts + "?month=2026-01";
  const header = "contract-edit-scope";
  const decemberScope = (await page.request.get(contracts + "?month=2025-12")).headers()[header];
  const januaryScope = (await page.request.get(january)).headers()[header];
  assert.ok(decemberScope && januaryScope && decemberScope !== januaryScope);

  // Exercise transport failures with the real response body and the published server's two month scopes.
  async function nextScope(scope) {
    await page.route(january, async route => {
      const response = await route.fetch();
      const headers = response.headers();
      if (scope) headers[header] = scope;
      else delete headers[header];
      await route.fulfill({ response, headers });
    }, { times: 1 });
  }
  await nextScope(null);
  await page.goto(origin + "/demo?view=work&month=2026-01");
  await page.getByText("2026-01の稼働一覧を取得できません。").waitFor();
  assert.equal(await button(page, "A社の内訳").count(), 0);
  await nextScope(decemberScope);
  await button(page, "再試行").press("Enter");
  await button(page, "A社の内訳").press("Enter");
  const detail = dialog(page, "A社 · 2026-01 の内訳");
  const editor = dialog(page, "A社 · 2026-01 の契約編集");
  const minimum = editor.getByLabel("下限（時間）");
  await button(detail, "月別契約を編集").press("Enter");
  await editor.getByText("編集元の版 0").waitFor();
  await minimum.fill("12");
  const held = holdRead("/v1/monthly-contracts?month=2026-01");
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  assert.equal(await held.captured, 200);
  const reading = page.getByText("月別契約を再取得中");
  await reading.waitFor();
  held.deliver();
  await reading.waitFor({ state: "detached" });
  async function save(scope, status) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === contracts && r.request().method() === "PUT"),
      button(editor, "契約を保存").press("Enter"),
    ]);
    assert.equal(await response.request().headerValue(header), scope);
    assert.deepEqual(response.request().postDataJSON(), { clientId: "a", month: "2026-01",
      version: 0, minimumSeconds: 43200, maximumSeconds: null });
    assert.equal(response.status(), status);
  }
  await save(decemberScope, 409);
  const stored = async () => (await (await page.request.get(january)).json()).clients.find(c => c.contract.clientId === "a").contract;
  assert.equal((await stored()).version, 0);
  await page.route(january, route => route.fulfill({ status: 503 }), { times: 1 });
  await button(editor, "最新版を読み直す").press("Enter");
  const readError = editor.getByText("最新の契約を取得できません。編集中の値を保持しています。");
  await readError.waitFor();
  assert.equal(await minimum.inputValue(), "12");
  await button(editor, "再試行").press("Enter");
  await readError.waitFor({ state: "detached" });
  await button(editor, "最新版を読み直す").press("Enter");
  await editor.waitFor({ state: "detached" });
  await button(detail, "月別契約を編集").press("Enter");
  assert.equal(await minimum.inputValue(), "");
  await minimum.fill("12");
  await save(januaryScope, 200);
  await editor.waitFor({ state: "detached" });
  assert.deepEqual(await stored(), { clientId: "a", month: "2026-01", version: 1, minimumSeconds: 43200, maximumSeconds: null });
});
