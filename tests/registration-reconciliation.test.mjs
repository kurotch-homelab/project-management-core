import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright-core";
import { clientId, otherOrganization, projectId } from "../packages/core-server/test/owner-fixture.ts";
import { registrationFixture } from "../packages/core-server/registration/fixture.mjs";
import { serveOwner } from "./owner-server.mjs";

async function openFixture(t) {
  const f = await registrationFixture(t);
  const { restart } = await serveOwner(t, f.processFixture(), { database: f.database,
    nodeArgs: ["--import", new URL("./owner-summary-clock.mjs", import.meta.url).href],
    entry: "packages/core-server/registration/test-server.mjs" });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "ja-JP", ignoreHTTPSErrors: true, serviceWorkers: "block",
    viewport: { width: Number(process.env.OWNER_WIDTH ?? 375), height: 800 }, colorScheme: process.env.OWNER_SCHEME ?? "light" });
  t.after(() => context.close());
  context.setDefaultTimeout(12_000);
  await context.route("**/*", route => [f.origin, f.issuer].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const page = await context.newPage();
  async function login() {
    await page.goto(f.origin + "/?view=settings", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
    await page.getByRole("button", { name: "ログアウト", exact: true }).waitFor();
  }
  await login();
  async function open(second) {
    await page.goto(f.origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^今日の未登録 / }).press("Enter");
    await page.getByRole("button", { name: new RegExp("18:00:" + second + "の候補") }).press("Enter");
    return page.getByRole("dialog", { name: "未登録候補の詳細" });
  }
  const reviewUrl = interval => f.origin + f.root + "/review?" + new URLSearchParams(interval);
  const confirmUrl = f.origin + f.root + "/confirm";
  const headers = { Origin: f.origin };
  async function register() {
    const interval = f.target();
    const options = (await (await page.request.get(reviewUrl(interval))).json()).options;
    const confirmation = { ...interval, confirmation: options[0].confirmation };
    const detail = await open("01");
    const pick = detail.getByRole("combobox", { name: "取引先・案件" });
    await pick.press("ArrowDown");
    assert.equal(await pick.locator("option:checked").innerText(), "架空A社 · Example project A");
    const received = page.waitForResponse(r => r.url() === confirmUrl && r.request().method() === "POST");
    await detail.getByRole("button", { name: "内容を確認して登録" }).press("Enter");
    const response = await received;
    return { status: response.status(), state: (await response.json()).state,
      repeat: () => page.request.post(confirmUrl, { headers, data: confirmation }) };
  }
  async function totals() {
    const url = f.origin + "/v1/monthly-contracts?month=2025-12";
    const { clients } = await (await page.request.get(url)).json();
    return [clientId, f.companyB].map(id => clients.find(row => row.contract.clientId === id).actual.seconds);
  }
  async function periods() {
    const summary = await (await page.request.get(f.origin + "/v1/time-summary?include=candidates")).json();
    return Object.values(summary.periods).map(p => [p.actual.seconds, p.candidates.seconds]);
  }
  return { f, page, login, restart, open, register, reviewUrl, totals, periods, headers };
}

test("a reassignment after receipt keeps the reviewed company's reservation pending", { timeout: 90_000 }, async t => {
  const { f, page, login, restart, register, totals, periods, headers } = await openFixture(t);
  f.fixture.afterReceive = async () => {
    const changed = await page.request.put(f.origin + "/v1/projects", { headers, data: {
      scope: f.scope, projectId, from: "2025-12-01", clientId: f.companyB, version: 1,
    } });
    assert.equal(changed.status(), 204);
  };
  const result = await register();
  assert.deepEqual([result.status, result.state], [202, "pending"]);
  await page.getByText("結果は保留です。再送を停止しました。").waitFor();
  assert.deepEqual(await f.rows(), [{ project_id: projectId, client_id: clientId, state: "pending" }]);
  assert.equal((await result.repeat()).status(), 409);
  assert.deepEqual(await totals(), [0, 2]);
  assert.deepEqual(await periods(), [[2, 6], [2, 6], [2, 6]]);
  await restart();
  await login();
  await page.goto(f.origin);
  await page.getByText(/保留・再送停止/).waitFor();
  assert.equal(f.calls.length, 1);
});

test("shortened and deleted records require reconciliation without sending their overlap again", { timeout: 90_000 }, async t => {
  const { f, page, login, restart, open, register, reviewUrl, totals, periods, headers } = await openFixture(t);
  const original = f.target();
  const result = await register();
  assert.deepEqual([result.status, result.state], [200, "confirmed"]);
  assert.deepEqual(await totals(), [2, 0]);
  const review = async interval => (await (await page.request.get(reviewUrl(interval))).json());
  assert.equal((await review(original)).state, "confirmed");
  const row = f.upstream.entries[0];
  row.end = f.target(2).start;
  async function needsReview(interval, second) {
    const data = await review(interval);
    assert.deepEqual([data.state, data.options], ["needsReview", []]);
    const detail = await open(second);
    await detail.getByText(/以前の登録と現在の記録を照合してください/).waitFor();
    assert.equal(await detail.getByText("登録済みです。").count(), 0);
    assert.equal(await detail.getByRole("button", { name: "内容を確認して登録" }).count(), 0);
    assert.equal((await result.repeat()).status(), 409);
    assert.deepEqual(await f.rows(), [{ project_id: projectId, client_id: clientId, state: "confirmed" }]);
    assert.equal(f.calls.length, 1);
  }
  await needsReview({ ...original, start: row.end }, "02");
  assert.deepEqual(await totals(), [1, 0]);
  assert.deepEqual(await periods(), [[1, 7], [1, 7], [1, 7]]);
  f.upstream.entries = [];
  assert.equal((await result.repeat()).status(), 409);
  await restart();
  await login();
  await needsReview(original, "01");
  assert.deepEqual(await totals(), [0, 0]);
  assert.deepEqual(await periods(), [[0, 8], [0, 8], [0, 8]]);
  assert.equal((await f.request(f.root + "/review?" + new URLSearchParams(original), "GET", undefined, { Cookie: "" })).status, 401);
  const member = f.upstream.member;
  f.upstream.member = "00000000-0000-4000-8000-000000000099";
  assert.equal((await page.request.get(reviewUrl(original))).status(), 409);
  f.upstream.member = member;
  assert.equal((await page.request.put(f.origin + "/v1/settings", { headers, data: { organizationId: otherOrganization } })).status(), 200);
  assert.equal((await page.request.get(reviewUrl(original))).status(), 409);
  assert.equal(f.calls.length, 1);
});
