import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { chromium } from "playwright-core";
import { createPool } from "@project-management/core-server/database";
import { ownerFixture, organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";
import { chooseOption, organizationSelect } from "./controls.mjs";
import { foreground, holdResponse } from "./foreground.mjs";
import { serveOwner } from "./owner-server.mjs";

test("owner reviews scoped device observations without changing registered work", { timeout: 120_000 }, async t => {
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, issuer, upstream, env } = fixture;
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const db = new URL("postgresql://summary_demo@localhost/summary_demo");
  db.searchParams.set("host", process.env.PGHOST);
  const pool = createPool({ connectionString: db.href });
  t.after(() => pool.end());
  assert.equal((await pool.query("SELECT 1 FROM sync_devices")).rowCount, 0);
  const clock = new URL("./owner-summary-clock.mjs", import.meta.url);
  const { output } = await serveOwner(t, fixture, { database: db.href, nodeArgs: ["--import", clock.href] });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "ja-JP", ignoreHTTPSErrors: true, serviceWorkers: "block",
    viewport: { width: Number(process.env.OWNER_WIDTH ?? 375), height: 800 }, colorScheme: process.env.OWNER_SCHEME ?? "dark" });
  await context.route("**/*", route => [origin, issuer].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const get = async path => {
    const res = await context.request.get(origin + path);
    assert.equal(res.status(), 200);
    return res.json();
  };
  const candidates = "/v1/candidates";
  assert.equal((await context.request.get(origin + candidates)).status(), 401);
  await page.goto(origin + "/?view=settings");
  await page.getByRole("button", { name: "ログイン", exact: true }).press("Enter");
  async function choose(tab, org) {
    await chooseOption(organizationSelect(tab), org);
    await tab.getByRole("button", { name: "保存", exact: true }).press("Enter");
    await tab.getByText("組織の選択を保存しました。").waitFor();
  }
  await choose(page, organization);
  const { scope } = await get("/v1/projects");
  const scopeFields = [issuer, env.OIDC_OWNER_SUBJECT, scope.connectionId, organization, scope.userId, scope.memberId];
  const devices = new Map();
  async function provision(id, number, fields) {
    const token = randomBytes(32).toString("base64url");
    devices.set(id, token);
    await pool.query(`INSERT INTO sync_devices (device_id, credential_digest,
      owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id, display_number)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [id, createHash("sha256").update(token).digest(), ...fields, number]);
  }
  const event = (position, capturedAt) => ({ position, eventId: "observation-" + position, capturedAt });
  async function sync(deviceId, events, through) {
    const res = await context.request.post(origin + "/v1/device-events", {
      headers: { Authorization: "Bearer " + devices.get(deviceId) }, data: { protocolVersion: 1, deviceId, events },
    });
    assert.equal(res.status(), 200);
    assert.equal((await res.json()).receivedThrough, through);
  }
  // One mismatch in any authenticated dimension excludes that registration.
  await provision("legacy", null, Array(6).fill(null));
  await sync("legacy", [event(1, "2025-12-24T09:00:00Z")], 1);
  for (let index = 0; index < scopeFields.length; index++) {
    const isolated = scopeFields.with(index, "other-scope");
    await provision("isolated-" + index, 90, isolated);
    await sync("isolated-" + index, [event(1, "2025-12-24T10:00:00Z")], 1);
  }
  await assert.rejects(pool.query("UPDATE sync_devices SET owner_issuer=$1, owner_subject=$2, connection_id=$3, organization_id=$4, user_id=$5, member_id=$6, display_number=3 WHERE device_id='legacy'", scopeFields));
  assert.equal((await get(candidates)).status, "unconnected");
  await page.goto(origin);
  await page.getByText("端末は未接続です。").waitFor();
  await provision("source-one", 1, scopeFields);
  await provision("source-two", 2, scopeFields);
  await pool.query("UPDATE sync_devices SET name = '机のPC' WHERE device_id = 'source-one'");
  await pool.query("UPDATE sync_devices SET platform = 'windows', registered_at = '2025-12-01T00:00:00Z' WHERE device_id = 'source-two'");
  const bearerOnly = await fetch(origin + candidates, { headers: { Authorization: "Bearer " + devices.get("source-one") } });
  assert.equal(bearerOnly.status, 401);
  assert.equal((await context.request.post(origin + "/v1/device-events", { data: {} })).status(), 401);
  const empty = await get(candidates);
  assert.equal(empty.status, "available");
  assert.deepEqual(empty.devices.map(d => d.lagSeconds), [null, null]);
  assert.equal(empty.periods.month.seconds, 0);
  await page.reload();
  await page.getByText("今月の候補はありません。").waitFor();
  // Missing positions and a retry cannot expose or count the later observation early.
  const captures = ["2025-11-30T14:59:59Z", "2025-11-30T15:00:00Z",
    "2025-12-21T14:59:59Z", "2025-12-21T15:00:00Z", "2025-12-23T14:59:59Z", "2025-12-23T15:00:00Z",
    "2025-12-24T11:00:00Z", "2025-12-24T11:00:01Z", "2025-12-24T11:00:02Z", "2025-12-24T11:00:03Z",
    "2025-12-24T11:00:04Z", "2025-12-24T12:00:01Z"].map((at, index) => event(index + 1, at));
  await sync("source-one", captures.slice(1).reverse(), 0);
  assert.deepEqual((await get(candidates)).devices, empty.devices);
  await sync("source-one", captures.slice(0, 1), captures.length);
  await sync("source-one", captures, captures.length);
  await sync("source-two", [event(1, "2025-12-24T11:00:01Z"), event(2, "2025-12-24T11:00:02Z")], 2);
  const { entries } = upstream;
  const base = entries[0];
  upstream.entries = [
    { ...base, end: "2025-12-24T11:00:01Z" },
    { ...base, id: "10000000-0000-4000-8000-000000000002", billable: false, start: "2025-12-24T11:00:03Z", end: "2025-12-24T11:00:04Z" },
    { ...base, id: "10000000-0000-4000-8000-000000000003", type: "break", start: "2025-12-24T11:00:04Z", end: null },
  ];
  const report = await get(candidates);
  assert.deepEqual(report.devices.map(d => [d.number, d.latestCapture, d.lagSeconds]), [
    [1, "2025-12-24T11:00:04Z", 3596], [2, "2025-12-24T11:00:02Z", 3598],
  ]);
  const periods = ["today", "week", "month"];
  assert.deepEqual(periods.map(p => report.periods[p].seconds), [3, 5, 7]);
  assert.deepEqual(report.periods.today.intervals[0], { start: "2025-12-24T11:00:01Z", end: "2025-12-24T11:00:03Z", seconds: 2,
    workspaces: [], projectId: null, allocated: false, open: false });
  assert.deepEqual(periods.map(p => report.periods[p].intervals.length), [2, 3, 4]);
  const summary = await get("/v1/time-summary");
  assert.deepEqual(periods.map(p => summary.periods[p].candidates.seconds), [3, 5, 7]);
  const contracts = await get("/v1/monthly-contracts?month=2025-12");
  const writes = [];
  const track = req => { if (!["GET", "HEAD"].includes(req.method())) writes.push(req.method()); };
  page.on("request", track);
  await page.reload();
  await page.getByText(/基準時 .*21:00:00/).waitFor();
  await page.getByText(/^机のPC · .*遅延 59分56秒/).waitFor();
  await page.getByText(/^Windows（2025\/12\/01 登録） · .*遅延 59分58秒/).waitFor();
  assert.equal(await page.getByText(/端末 \d/).count(), 0);
  const labels = ["今日", "今週", "今月"];
  for (const [i, seconds] of [3, 5, 7].entries()) {
    const trigger = page.getByRole("button", { name: labels[i] + "の未登録 " + seconds + "秒", exact: true });
    await trigger.press("Enter");
    const panel = page.getByRole("dialog", { name: labels[i] + "の未登録候補", exact: true });
    assert.equal(await panel.getByRole("combobox").inputValue(), periods[i]);
    await panel.getByRole("combobox").selectOption("today");
    const filtered = page.getByRole("dialog", { name: "今日の未登録候補", exact: true });
    const row = filtered.getByRole("button", { name: /20:00:01.*2秒/ });
    await row.press("Enter");
    const detail = page.getByRole("dialog", { name: "未登録候補の詳細" });
    await detail.getByText(/20:00:03/).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await filtered.getByRole("combobox").inputValue(), "today");
    assert.ok(await row.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Escape");
    assert.ok(await trigger.evaluate(el => el === document.activeElement));
  }
  const recent = page.getByRole("button", { name: /20:00:01.*2秒/ });
  await recent.press("Enter");
  await page.getByRole("dialog").getByText("2秒", { exact: true }).waitFor();
  await page.getByRole("button", { name: "戻る", exact: true }).press("Enter");
  assert.ok(await recent.evaluate(el => el === document.activeElement));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const review = page.getByRole("button", { name: "未登録を確認（4件）" });
  await review.press("Enter");
  await page.getByRole("dialog", { name: "今月の未登録候補" }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(writes, []);
  assert.deepEqual(await get("/v1/time-summary"), summary);
  assert.deepEqual(await get("/v1/monthly-contracts?month=2025-12"), contracts);
  assert.equal((await pool.query("SELECT 1 FROM monthly_contracts")).rowCount, 0);
  for (const secret of ["observation-", ...devices.keys(), ...devices.values(), env.SOLIDTIME_TOKEN]) {
    assert.ok(!JSON.stringify(report).includes(secret) && !output.join("").includes(secret));
  }
  // A verified response from the former organization is delivered after the new view.
  const peer = await context.newPage();
  await peer.goto(origin + "/?view=settings");
  const held = await holdResponse(page, origin + "/v1/time-summary?include=candidates", "GET");
  await foreground(page, "focus");
  assert.equal(await held.captured, 200);
  await choose(peer, otherOrganization);
  await page.getByText("端末は未接続です。").waitFor();
  await held.release();
  assert.equal(await recent.count(), 0);
  await choose(peer, organization);
  await review.waitFor();
  await pool.query("ALTER TABLE sync_devices RENAME TO unavailable_devices");
  await foreground(page, "focus");
  await page.getByText("端末の同期状況と候補を取得できません。", { exact: false }).waitFor();
  assert.equal(await recent.count(), 0);
  await pool.query("ALTER TABLE unavailable_devices RENAME TO sync_devices");
  await page.getByRole("button", { name: "候補を再取得", exact: true }).press("Enter");
  await review.waitFor();

  // A later receipt adds a week-only interval. A slower read cannot undo it or reset the active filter.
  const prior = await holdResponse(page, origin + "/v1/time-summary?include=candidates", "GET");
  await foreground(page, "focus");
  assert.equal(await prior.captured, 200);
  await sync("source-two", [event(3, "2025-12-22T06:00:00Z")], 3);
  await foreground(page, "pageshow");
  const week = page.getByRole("button", { name: "今週の未登録 6秒", exact: true });
  await week.press("Enter");
  await page.getByRole("combobox", { name: "対象期間" }).selectOption("today");
  await prior.release();
  await page.getByRole("dialog", { name: "今日の未登録候補" }).getByText(/2件 · 合計 3秒/).waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await week.evaluate(el => el === document.activeElement));
  assert.deepEqual(writes, []);

  // Eight observed seconds today, including a two-second billable record.
  await sync("source-one", [event(13, "2025-12-24T11:00:05Z"), event(14, "2025-12-24T11:00:06Z")], 14);
  const registered = [{ ...base, start: "2025-12-24T11:00:01Z", end: "2025-12-24T11:00:03Z" }];
  async function expectSnapshot(actual, candidate) {
    const actualButton = page.getByRole("button", { name: "今日の実績 " + actual, exact: true });
    const candidateButton = page.getByRole("button", { name: /^今日の未登録 / });
    await actualButton.waitFor();
    const labels = [await actualButton.getAttribute("aria-label"), await candidateButton.getAttribute("aria-label")];
    assert.deepEqual(labels, ["今日の実績 " + actual, "今日の未登録 " + candidate], "actual and candidate snapshot");
    await actualButton.press("Enter");
    const actualDetail = page.getByRole("dialog", { name: "今日の実績内訳" });
    assert.equal(await actualDetail.locator("tbody tr").count(), actual === "2秒" ? 1 : 0);
    await page.keyboard.press("Escape");
    await candidateButton.press("Enter");
    const list = page.getByRole("dialog", { name: "今日の未登録候補" });
    await list.getByText("合計 " + candidate, { exact: false }).waitFor();
    // The two registered seconds split the seven-second observation starting at 20:00.
    const block = list.getByRole("button", { name: actual === "2秒" ? /20:00:03.*4秒/ : /20:00:00.*7秒/ });
    await block.press("Enter");
    await page.getByRole("dialog", { name: "未登録候補の詳細" }).getByText(/20:00:07/).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
  for (const before of [true, false]) {
    upstream.entries = before ? registered : [];
    // This catalog response follows the real summary response. Change only the upstream
    // fixture, before the browser can make another read or publish the completed refresh.
    const catalog = await holdResponse(page, origin + "/v1/projects", "GET");
    await foreground(page, "focus");
    assert.equal(await catalog.captured, 200);
    assert.equal(await page.getByRole("button", { name: /^今日の実績 / }).count(), 0);
    upstream.entries = before ? [] : registered;
    await catalog.release();
    await expectSnapshot(before ? "2秒" : "0h", before ? "6秒" : "8秒");
    await foreground(page, "pageshow");
    await expectSnapshot(before ? "0h" : "2秒", before ? "8秒" : "6秒");
  }
  upstream.fail = true;
  await foreground(page, "focus");
  await page.getByText("稼働情報を取得できません。").waitFor();
  assert.equal(await page.getByRole("button", { name: /^今日の(実績|未登録) / }).count(), 0);
  upstream.entries = [];
  upstream.fail = false;
  await page.getByRole("button", { name: "再試行", exact: true }).press("Enter");
  await expectSnapshot("0h", "8秒");
  assert.deepEqual(writes, []);

  const oldOwnerRead = await holdResponse(page, origin + "/v1/time-summary?include=candidates", "GET");
  await foreground(page, "focus");
  assert.equal(await oldOwnerRead.captured, 200);
  const member = upstream.member;
  upstream.member = "00000000-0000-4000-8000-000000000092";
  await foreground(page, "pageshow");
  await page.getByText("端末は未接続です。").waitFor();
  await oldOwnerRead.release();
  assert.equal(await page.getByRole("button", { name: "今日の未登録 8秒" }).count(), 0);
  upstream.member = member;
  const user = upstream.user;
  upstream.user = otherOrganization;
  await foreground(page, "focus");
  await page.getByText("稼働情報を取得できません。").waitFor();
  assert.equal(await page.getByRole("button", { name: /^今日の(実績|未登録) / }).count(), 0);
  upstream.user = user;
  await page.getByRole("button", { name: "再試行", exact: true }).press("Enter");
  await expectSnapshot("0h", "8秒");
  assert.deepEqual(writes, []);

  await pool.query("UPDATE sync_devices SET revoked_at = now() WHERE device_id='source-one'");
  assert.deepEqual((await get(candidates)).devices.map(d => d.number), [2]);
  await pool.query("UPDATE sync_devices SET expires_at = now() WHERE device_id='source-two'");
  assert.equal((await get(candidates)).status, "unconnected");
});
