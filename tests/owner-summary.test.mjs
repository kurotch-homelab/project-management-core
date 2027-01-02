import assert from "node:assert/strict";
import test from "node:test";
import { createPool } from "@project-management/core-server/database";
import { chromium } from "playwright-core";
import { ownerFixture, clientId, projectId, organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";
import { checkMonthRefresh } from "./owner-month-refresh.mjs";
import { checkSaveReturn } from "./owner-save-return.mjs";
import { checkOwnerSaveScope } from "./owner-save-scope.mjs";
import { checkOwnerDraft } from "./owner-contract-draft.mjs";
import { chooseOption, logout, noOrganization, openPage, organizationSelect } from "./controls.mjs";
import { foreground, holdResponse } from "./foreground.mjs";
import { serveOwner } from "./owner-server.mjs";

const contracts = "/v1/monthly-contracts";
const december = contracts + "?month=2025-12";
const secondClient = "00000000-0000-4000-8000-000000000010";
const tokenName = "Contract-Edit-Scope";
function entries() {
  const intervals = [
    ["2025-11-30T14:59:59Z", "2025-11-30T15:00:02Z"],
    ["2025-12-15T04:00:00Z", "2025-12-15T05:00:00Z"],
    ["2025-12-22T04:00:00Z", "2025-12-22T05:00:00Z"],
    ["2025-12-23T14:59:58Z", "2025-12-23T15:00:03Z"],
    ["2025-12-24T01:00:00Z", "2025-12-24T01:00:07Z"],
    ["2025-12-24T02:00:00Z", "2025-12-24T03:00:00Z"],
    ["2025-12-24T04:00:00Z", "2025-12-24T05:00:00Z"],
  ];
  return intervals.map(([start, end], i) => ({
    id: "00000000-0000-4000-8000-" + String(i + 20).padStart(12, "0"),
    project_id: i === 4 ? null : projectId, billable: i !== 5, type: i === 6 ? "break" : "work", start, end,
  })).reverse();
}

test("owner signs in, attributes work and edits forecasts against an empty contract database", async t => {
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, issuer, upstream, env } = fixture;
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const database = new URL("postgresql://summary_demo@localhost/summary_demo");
  database.searchParams.set("host", process.env.PGHOST);
  const pool = createPool({ connectionString: database.href });
  t.after(() => pool.end());
  for (const table of ["monthly_contracts", "project_history"]) {
    assert.equal((await pool.query("SELECT 1 FROM " + table)).rowCount, 0);
  }
  upstream.entries = entries();
  upstream.clients.push({ id: secondClient, name: "取引先サンプル", is_archived: false });
  const { output } = await serveOwner(t, fixture, { database: database.href,
    nodeArgs: ["--import", "./tests/owner-summary-clock.mjs"] });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: Number(process.env.OWNER_WIDTH ?? 1280), height: 800 },
    colorScheme: process.env.OWNER_SCHEME ?? "light", locale: "ja-JP", ignoreHTTPSErrors: true, serviceWorkers: "block" });
  context.setDefaultTimeout(10000);
  const external = [];
  await context.route("**/*", route => {
    if ([origin, issuer].includes(new URL(route.request().url()).origin)) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  page.on("console", msg => output.push(msg.text()));
  const get = path => context.request.get(origin + path);
  const put = (path, data, headers = {}) => context.request.put(origin + path, { data, headers: { Origin: origin, ...headers } });
  async function denied() {
    for (const path of ["/v1/time-summary", december]) assert.equal((await get(path)).status(), 401);
    assert.equal((await put(contracts, {})).status(), 401);
  }
  await denied();
  await page.goto(origin);
  await openPage(page, "接続");
  const login = page.getByRole("button", { name: "ログイン", exact: true });
  upstream.subject = "example-other";
  await login.press("Enter");
  await page.getByText("このアカウントではログインできません。").waitFor();
  await denied();
  upstream.subject = env.OIDC_OWNER_SUBJECT;
  await login.press("Enter");
  await chooseOption(organizationSelect(page), organization);
  await page.getByRole("button", { name: "保存", exact: true }).press("Enter");
  await page.getByText("組織の選択を保存しました。").waitFor();
  assert.equal((await context.request.post(origin + "/v1/device-events", { data: {} })).status(), 401);
  const directory = await (await get("/v1/projects")).json();
  for (const [version, from, target] of [
    [0, "2025-11-30", clientId], [1, "2025-12-01", null],
    [2, "2025-12-02", clientId], [3, "2025-12-20", secondClient],
  ]) {
    assert.equal((await put("/v1/projects", { scope: directory.scope, projectId, version, from, clientId: target })).status(), 204);
  }
  const periods = (await (await get("/v1/time-summary")).json()).periods;
  assert.deepEqual(Object.values(periods).map(p => p.actual.seconds), [10, 3612, 7214]);
  assert.deepEqual(periods.month.candidates, { status: "unconnected", seconds: null });
  const previous = await (await get(contracts + "?month=2025-11")).json();
  assert.deepEqual(previous.clients.map(c => [c.actual.seconds, c.forecast.status]), [[1, "pastMonth"], [0, "pastMonth"]]);
  await openPage(page, "ホーム");
  const actual = page.getByRole("button", { name: "今月の実績 2h14秒", exact: true });
  await actual.waitFor();
  const cdp = await context.newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: ".home-period h3" });
  const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
  assert.ok(fonts.some(f => f.glyphCount > 0 && !/lastresort/i.test(f.familyName)), "Japanese period heading has rendered glyphs");
  await cdp.detach();
  await actual.press("Enter");
  const details = page.getByRole("dialog", { name: "今月の実績内訳" });
  await details.getByText("案件未割当", { exact: true }).waitFor();
  await details.getByText("所属履歴不明・Example project A").waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await actual.evaluate(el => el === document.activeElement));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // The month holds two seconds before the project's membership resumed and seven seconds without a project.
  async function checkPartial() {
    await page.getByText("所属が未確定の時間が 2秒 あります（案件 1 件）。").waitFor();
    await page.getByText("案件のない時間記録が 7秒 あります。", { exact: false }).waitFor();
    assert.equal(await page.getByRole("link", { name: "案件の所属を確認" }).getAttribute("href"), "/?view=projects");
  }
  await checkPartial();
  const homeRow = page.getByRole("button", { name: "取引先サンプルの案件内訳" });
  await homeRow.press("Enter");
  const detail = page.getByRole("dialog", { name: "取引先サンプル · 2025-12 の内訳" });
  await detail.getByText("直近2週間の曜日ごとの実績から計算（2025-12-10 〜 2025-12-23）").waitFor();
  await detail.getByText("集計時点の実績 1h5秒 ＋ 月末までの見込み 約30分").waitFor();
  const edit = detail.getByRole("button", { name: "月別契約を編集" });
  const save = page.getByRole("button", { name: "契約を保存" });
  await edit.press("Enter");
  const limit = page.getByRole("textbox", { name: "上限（時間）" });
  await limit.fill("1.5");
  // A foreground read can temporarily disable saving. Enter must reach the enabled control.
  const [written] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + contracts && r.request().method() === "PUT"),
    save.and(page.locator(":enabled")).press("Enter"),
  ]);
  assert.equal(written.status(), 200);
  const receipt = await written.json();
  assert.deepEqual([receipt.clientId, receipt.maximumSeconds, receipt.version], [secondClient, 5400, 1]);
  await detail.getByText("1分未満超過見込み", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.reload();
  await homeRow.getByText("1分未満超過見込み").waitFor();
  const read = await get(december);
  const { clients } = await read.json();
  assert.deepEqual(clients.map(c => [c.actual.seconds, c.forecast.seconds]), [[3600, 3600], [3605, 5406]]);
  assert.equal(clients[1].contract.version, 1);
  assert.deepEqual((await pool.query("SELECT organization_id, client_id, month, maximum_seconds, version FROM monthly_contracts")).rows,
    [{ organization_id: organization, client_id: secondClient, month: "2025-12", maximum_seconds: "5400", version: "1" }]);

  const peer = await context.newPage();
  await peer.goto(origin + "/?view=settings");
  for (const view of ["work", "home"]) {
    await t.test(view + " hides stale monthly totals during revalidation", () =>
      checkMonthRefresh({ page, origin, pool, upstream, projectId, clientId: secondClient, view }));
    const scopeId = "00000000-0000-4000-8000-" + (view === "work" ? "000000000103" : "000000000104");
    upstream.clients.push({ id: scopeId, name: "保存先確認", is_archived: false });
    await t.test(view + " verifies the original save scope before and after a conflict", () =>
      checkOwnerSaveScope({ page, pool, upstream, origin, clientId: scopeId, view }));
    upstream.clients.pop();
    const returnId = "00000000-0000-4000-8000-" + (view === "work" ? "000000000105" : "000000000106");
    upstream.clients.push({ id: returnId, name: "復帰確認", is_archived: false });
    await t.test(view + " reports an interrupted save and retries once in its original scope", () =>
      checkSaveReturn({ page, peer, origin, pool, upstream, clientId: returnId, view }));
    upstream.clients.pop();
    const draftId = "00000000-0000-4000-8000-" + (view === "work" ? "000000000101" : "000000000102");
    upstream.clients.push({ id: draftId, name: "契約確認用", is_archived: false });
    await checkOwnerDraft({ page, peer, pool, origin, clientId: draftId, view });
    upstream.clients.pop();
  }
  await page.getByRole("link", { name: "要調整を開く" }).press("Enter");
  const workRow = page.getByRole("button", { name: "取引先サンプルの内訳" });
  await checkPartial();
  await workRow.press("Enter");
  await edit.press("Enter");
  await limit.fill("3");
  assert.equal((await put(contracts, { ...clients[1].contract, maximumSeconds: 5200 },
    { [tokenName]: read.headers()[tokenName.toLowerCase()] })).status(), 200);
  await page.bringToFront();
  await foreground(page, "focus");
  const conflict = page.waitForResponse(r => r.url() === origin + contracts && r.request().method() === "PUT");
  await save.and(page.locator(":enabled")).press("Enter");
  assert.equal((await conflict).status(), 409);
  await page.getByText("契約の版が競合しました").waitFor();
  assert.equal(await limit.inputValue(), "3");
  await page.getByText("編集元の版 1").waitFor();
  await page.getByRole("button", { name: "最新版を読み直す" }).press("Enter");
  await page.getByRole("dialog", { name: "取引先サンプル · 2025-12 の契約編集" }).waitFor({ state: "detached" });
  await detail.getByText("約3分超過見込み", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  assert.ok(await workRow.evaluate(el => el === document.activeElement));
  await page.getByRole("checkbox", { name: "要調整" }).press("Space");
  // Changing month and client while the previous month is still on the wire
  // must not reuse the previous input, version or report.
  const oldLimit = "5:43:21";
  const oldEditor = page.getByRole("dialog", { name: "取引先サンプル · 2025-12 の契約編集" });
  const openDraft = async row => {
    await row.press("Enter");
    await edit.and(page.locator(":enabled")).press("Enter");
    await limit.fill(oldLimit);
  };
  const assertNoDraft = async () => {
    await oldEditor.waitFor({ state: "detached" });
    await page.waitForFunction(oldValue =>
      Array.from(document.querySelectorAll("input")).every(input => input.value !== oldValue), oldLimit);
  };
  await openDraft(workRow);
  const oldMonth = await holdResponse(page, origin + december, "GET");
  await page.evaluate(() => window.dispatchEvent(new Event("storage")));
  assert.equal(await oldMonth.captured, 200);
  await page.keyboard.press("Escape");
  await oldEditor.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "detached" });
  await page.getByLabel("対象月").fill("2025-11");
  await page.getByText("確定実績").first().waitFor();
  await oldMonth.release();
  assert.match(page.url(), /month=2025-11/);
  await page.getByRole("button", { name: "Example clientの内訳" }).press("Enter");
  await page.getByRole("button", { name: "月別契約を編集" }).press("Enter");
  await page.getByRole("dialog", { name: "Example client · 2025-11 の契約編集" })
    .getByText("編集元の版 0").waitFor();
  assert.equal(await limit.inputValue(), "");
  await assertNoDraft();
  await page.keyboard.press("Escape");
  await limit.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await openPage(page, "ホーム");
  await homeRow.waitFor();

  async function choose(id) {
    await chooseOption(organizationSelect(peer), id || noOrganization);
    await peer.getByRole("button", { name: "保存", exact: true }).press("Enter");
    await peer.getByText("組織の選択を保存しました。").waitFor();
  }
  await openDraft(homeRow);
  const delayed = await holdResponse(page, origin + "/v1/time-summary?include=candidates", "GET");
  await foreground(page, "focus");
  assert.equal(await delayed.captured, 200);
  upstream.entries = [];
  await choose(otherOrganization);
  await page.getByRole("button", { name: "今月の実績 0h", exact: true }).waitFor();
  await homeRow.getByText("予測準備中").first().waitFor();
  await delayed.release();
  await assertNoDraft();
  assert.equal(await actual.count(), 0);
  assert.equal((await (await get(december)).json()).clients[1].contract.version, 0);
  assert.equal((await put(contracts, clients[1].contract, { [tokenName]: read.headers()[tokenName.toLowerCase()] })).status(), 409);
  await openDraft(homeRow);
  await choose("");
  await page.getByText("時間記録の組織を選んでいません").waitFor();
  assert.equal(await homeRow.count(), 0);
  await assertNoDraft();
  await choose(organization);
  await homeRow.waitFor();
  upstream.fail = true;
  await foreground(page, "pageshow");
  const retry = page.getByRole("button", { name: "再試行" });
  await retry.waitFor();
  assert.equal(await homeRow.count(), 0);
  assert.equal(await page.getByRole("button", { name: /今月の実績/ }).count(), 0);
  upstream.fail = false;
  upstream.entries = entries();
  await retry.press("Enter");
  await actual.waitFor();
  await openDraft(homeRow);
  // A monthly 503 carries no identity. Change membership without a window
  // event: retrying that same failed read must discard the former member's draft.
  await pool.query("ALTER TABLE monthly_contracts RENAME TO offline_contracts");
  await page.bringToFront();
  await foreground(page, "visibilitychange");
  const draftRetry = oldEditor.getByRole("button", { name: "再試行" });
  await draftRetry.waitFor();
  const member = upstream.member;
  upstream.member = "00000000-0000-4000-8000-000000000091";
  await draftRetry.press("Enter");
  await assertNoDraft();
  await page.getByText("月別契約を取得できません。", { exact: false }).waitFor();
  await pool.query("ALTER TABLE offline_contracts RENAME TO monthly_contracts");
  await retry.press("Enter");
  await homeRow.getByText("予測準備中").first().waitFor();
  const otherMember = await (await get(december)).json();
  assert.ok(otherMember.clients.every(c => c.contract.version === 0 && c.actual.seconds === 0));
  assert.equal((await put(contracts, clients[1].contract, { [tokenName]: read.headers()[tokenName.toLowerCase()] })).status(), 409);
  await openDraft(homeRow);
  upstream.member = member;
  const expectedUser = upstream.user;
  upstream.user = otherOrganization;
  assert.equal((await get("/v1/time-summary")).status(), 503);
  await foreground(page, "focus");
  await retry.waitFor();
  await assertNoDraft();
  upstream.user = expectedUser;
  await retry.press("Enter");
  await openDraft(homeRow);
  await logout(peer);
  await page.getByText(/本人確認のためログインしてください/).waitFor();
  await denied();
  await assertNoDraft();
  assert.equal(await homeRow.count(), 0);
  assert.deepEqual(external, []);
  output.push(await page.content());
  for (const secret of [env.SOLIDTIME_TOKEN, env.OIDC_CLIENT_SECRET, "fixture-access-token"]) {
    assert.ok(output.every(line => !line.includes(secret)), "credential on a public surface");
  }
});
