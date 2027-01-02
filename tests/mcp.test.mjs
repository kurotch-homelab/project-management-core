import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { createPool } from "@project-management/core-server/database";
import { projectFixture } from "./owner-project-fixture.mjs";
import { openPage, organizationSelect } from "./controls.mjs";
import { revalidate } from "./foreground.mjs";
import { clientId, projectId, organization, otherOrganization } from "../packages/core-server/test/owner-fixture.ts";

const endpoint = "/v1/mcp-settings";
const exampleId = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

// A bearer-only client with its own HTTP transport and no browser cookies.
function reader(origin, token) {
  let serial = 0;
  function post(method, params, notification = false) {
    return fetch(origin + "/mcp", {
      method: "POST", signal: AbortSignal.timeout(10_000), headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        Authorization: "Bearer " + token, "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id: ++serial }), method, params }),
    });
  }
  async function rpc(method, params) {
    const response = await post(method, params);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.id, serial);
    assert.equal(body.jsonrpc, "2.0");
    return body;
  }
  async function call(name, args) {
    const { result } = await rpc("tools/call", { name, arguments: args });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  return { post, rpc, call };
}

test("owner permits and revokes a scoped MCP reader", { timeout: 90_000 }, async t => {
  const f = await projectFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  const { env, upstream, origin } = f;
  const owner = await f.session(Number(process.env.OWNER_WIDTH ?? 375), process.env.OWNER_SCHEME ?? "dark");
  t.after(() => owner.context.close());
  await owner.select(organization);
  const page = owner.settings;
  const directory = await (await owner.get("/v1/projects")).json();
  upstream.clients[0].name = "架空B社";
  const grant = async (id, target) => assert.equal((await owner.put("/v1/projects",
    { scope: directory.scope, projectId: id, version: 0, from: "2025-11-01", clientId: target })).status(), 204);
  await grant(projectId, clientId);
  function entry(id, project, date, seconds) {
    const start = date + "T00:00:00Z";
    return { id: exampleId(id), project_id: project, start, end: new Date(Date.parse(start) + seconds * 1000).toISOString().replace(".000Z", "Z"),
      type: "work", billable: true };
  }
  upstream.entries = [
    entry(20, projectId, "2025-12-10", 3600), entry(21, projectId, "2025-12-22", 1800),
    entry(22, projectId, "2025-12-24", 600), entry(23, null, "2025-12-24", 7200),
  ];
  const monthPath = "/v1/monthly-contracts?month=2025-12";
  const monthly = await owner.get(monthPath);
  assert.equal((await owner.put("/v1/monthly-contracts", { month: "2025-12", clientId, minimumSeconds: 3600,
    maximumSeconds: 7200, version: 0 }, { "Contract-Edit-Scope": monthly.headers()["contract-edit-scope"] })).status(), 200);
  await openPage(page, "MCP連携");
  const toggle = page.getByRole("switch");
  await toggle.waitFor();
  assert.equal(await toggle.isChecked(), false);
  assert.equal((await reader(origin, "x".repeat(43)).post("tools/list", {})).status, 401);
  await toggle.press("Space");
  await page.getByRole("button", { name: "接続を追加" }).press("Enter");
  await page.getByLabel("アプリ名", { exact: true }).fill("テスト用集計");
  await page.getByText("取引先を選択", { exact: true }).click();
  await page.getByRole("option", { name: "架空B社" }).click();
  await page.keyboard.press("Escape");
  await page.getByLabel("架空B社の別名").fill("Blue");
  await page.getByRole("button", { name: "渡す内容を確認" }).press("Enter");
  await page.getByText(/テスト用集計 に渡る別名.*Blue/).waitFor();
  await page.getByText(/今日・今週・今月の請求実績/).waitFor();
  await page.getByRole("button", { name: "この範囲で許可" }).press("Enter");
  const secret = page.getByRole("textbox", { name: "接続トークン" });
  await secret.waitFor();
  assert.ok(await secret.evaluate(el => el === document.activeElement));
  const client = reader(origin, await secret.inputValue());
  await page.reload();
  await page.getByText("架空B社 → Blue").waitFor();
  assert.equal(await secret.count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await page.evaluate(() => document.body.classList.contains("awsui-dark-mode")), (process.env.OWNER_SCHEME ?? "dark") === "dark");
  const init = await client.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "example", version: "1" } });
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal((await client.post("notifications/initialized", {}, true)).status, 202);
  const list = await client.rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map(t => t.name), ["get_work_summary", "get_client_forecast"]);
  assert.deepEqual(list.result.tools[1].inputSchema.properties.alias.enum, ["Blue"]);
  assert.equal((await client.rpc("tools/call", { name: "set_contract", arguments: {} })).error.code, -32602);
  async function compare(candidateStatus) {
    const periods = (await (await owner.get("/v1/time-summary?clientId=" + clientId)).json()).periods;
    const result = [];
    for (const [index, period] of ["today", "week", "month"].entries()) {
      const data = await client.call("get_work_summary", { period });
      const web = periods[period];
      assert.equal(data.actualSeconds, [600, 2400, 6000][index]);
      assert.deepEqual(data, { aliases: ["Blue"], asOf: "2025-12-24T12:00:00Z", period,
        startDate: web.startDate, endDateExclusive: web.endDateExclusive, actualSeconds: web.actual.seconds,
        candidates: web.candidates, baselineSeconds: web.baselineSeconds,
        utilizationPercent: 100 * web.actual.seconds / web.baselineSeconds });
      assert.deepEqual(data.candidates, { status: candidateStatus, seconds: null });
      result.push(data);
    }
    const { clients: [web] } = await (await owner.get(monthPath + "&clientId=" + clientId)).json();
    const data = await client.call("get_client_forecast", { alias: "Blue" });
    assert.deepEqual(data, { alias: "Blue", asOf: "2025-12-24T12:00:00Z", month: "2025-12", actualSeconds: web.actual.seconds,
      minimumSeconds: 3600, maximumSeconds: 7200, neededToMinimumSeconds: web.neededToMinimumSeconds,
      remainingToMaximumSeconds: web.remainingToMaximumSeconds, forecast: web.forecast });
    return [...result, data];
  }
  await compare("unconnected");
  // The preview asks for the numbers the connected app receives, not for the owner's own forecast.
  const previewed = page.waitForRequest(request => new URL(request.url()).searchParams.get("basis") === "selectedClients");
  await page.getByRole("button", { name: "集計を確認" }).press("Enter");
  await previewed;
  const preview = page.getByRole("region", { name: "共有範囲の集計" });
  await preview.getByText(/今日.*実績 10分/).waitFor();
  await preview.getByText(/今週.*実績 40分/).waitFor();
  await preview.getByText(/今月.*実績 1h40分/).waitFor();
  await preview.getByText("2025-12-24T12:00:00Z").waitFor();
  await preview.getByText(/Blue.*2025-12 月末見込み/).waitFor();
  await preview.getByText(/今日.*未登録候補 端末未接続/).waitFor();
  async function checkPreview(label) {
    await page.reload();
    await page.getByRole("button", { name: "集計を確認" }).press("Enter");
    await preview.getByText(label).waitFor();
  }
  const db = createPool({ connectionString: f.database.href, statement_timeout: 8000 });
  t.after(() => db.end());
  const deviceToken = randomBytes(32).toString("base64url");
  const scope = directory.scope;
  await db.query(`INSERT INTO sync_devices (device_id, credential_digest, owner_issuer, owner_subject,
    connection_id, organization_id, user_id, member_id, display_number, name, platform, registered_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'自宅のPC','windows','2025-12-01T00:00:00Z')`,
    ["sample-device", createHash("sha256").update(deviceToken).digest(), f.issuer, env.OIDC_OWNER_SUBJECT,
      scope.connectionId, scope.organizationId, scope.userId, scope.memberId]);
  const get = async path => {
    const response = await owner.get(path);
    assert.equal(response.status(), 200);
    return response.json();
  };
  const withDetails = "/v1/time-summary?include=candidates";
  const before = await compare("unattributed");
  assert.equal((await get(withDetails)).candidateReport.periods.today.seconds, 0);
  await checkPreview(/今日.*未登録候補 取引先別に集計できません/);
  const sync = await fetch(origin + "/v1/device-events", { method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + deviceToken },
    body: JSON.stringify({ protocolVersion: 1, deviceId: "sample-device", events: [
      { position: 1, eventId: "during-work", capturedAt: "2025-12-24T00:00:01Z" },
      { position: 2, eventId: "outside-work", capturedAt: "2025-12-24T05:00:00Z" },
    ] }) });
  assert.equal(sync.status, 200);
  const report = await get("/v1/candidates");
  assert.equal(report.periods.today.seconds, 1);
  assert.deepEqual(report.devices.map(({ name, platform, registeredAt }) => [name, platform, registeredAt]), [["自宅のPC", "windows", "2025-12-01T00:00:00Z"]]);
  assert.deepEqual((await get(withDetails)).candidateReport, report);
  assert.ok(!Object.hasOwn(await get(withDetails + "&clientId=" + clientId), "candidateReport"));
  assert.deepEqual(await compare("unattributed"), before);
  // Only this test's disposable database is used. Actuals stay readable if
  // device observations cannot be retrieved.
  await db.query("ALTER TABLE device_events RENAME TO offline_events");
  try {
    await compare("unavailable");
    await checkPreview(/今日.*未登録候補 取得できません/);
  } finally {
    await db.query("ALTER TABLE offline_events RENAME TO device_events");
  }
  const a = exampleId(41);
  upstream.clients.push({ id: a, name: "架空A社", is_archived: false });
  upstream.extraProjects.push({ id: exampleId(42), name: "架空案件", client_id: a, is_archived: false, is_billable: true });
  await grant(exampleId(42), a);
  upstream.entries.push(entry(43, exampleId(42), "2025-11-01", 14400), entry(44, exampleId(42), "2025-12-24", 28800));
  assert.deepEqual(await compare("unattributed"), before);
  assert.equal((await get(withDetails)).candidateReport.periods.today.seconds, 0);
  assert.equal((await (await owner.get("/v1/time-summary")).json()).periods.today.actual.seconds, 36600);
  const write = async input => owner.put(endpoint, input, { "If-Match": (await owner.get(endpoint)).headers().etag });
  const view = await (await owner.get(endpoint)).json();
  assert.deepEqual(view.connections[0].clients, [{ clientId, alias: "Blue" }]);
  const red = await write({ name: "別の接続", clients: [{ clientId: a, alias: "Red" }] });
  assert.equal(red.status(), 201);
  const second = reader(origin, (await red.json()).token);
  assert.deepEqual((await second.call("get_work_summary", { period: "today" })).aliases, ["Red"]);
  const blue = view.connections[0];
  const keep = { clientId: a, alias: "Red" };
  assert.equal((await write({ ...blue, clients: [...blue.clients, keep] })).status(), 204);
  const both = await client.call("get_work_summary", { period: "today" });
  assert.deepEqual(both.aliases, ["Blue", "Red"]);
  assert.equal(both.actualSeconds, 29400);
  assert.equal((await write({ ...blue, clients: [keep] })).status(), 204);
  assert.equal((await client.call("get_work_summary", { period: "today" })).actualSeconds, 28800);
  assert.equal((await client.rpc("tools/call", { name: "get_client_forecast", arguments: { alias: "Blue" } })).error.code, -32602);
  assert.equal((await write(blue)).status(), 204);
  const invalid = await write({ ...view.connections[0], clients: [{ clientId, alias: "架空B社" }] });
  assert.equal(invalid.status(), 400);
  await page.reload();
  await page.getByRole("row").filter({ hasText: "テスト用集計" }).getByRole("button", { name: "許可を変更" }).press("Enter");
  await page.getByLabel("架空B社の別名").fill("Sky");
  await page.getByRole("button", { name: "渡す内容を確認" }).press("Enter");
  await page.getByRole("button", { name: "この範囲で許可" }).press("Enter");
  await page.getByText("架空B社 → Sky").waitFor();
  assert.equal((await client.rpc("tools/call", { name: "get_client_forecast", arguments: { alias: "Blue" } })).error.code, -32602);
  assert.equal((await client.call("get_client_forecast", { alias: "Sky" })).alias, "Sky");
  await owner.select(otherOrganization);
  assert.equal((await get("/v1/candidates")).status, "unconnected");
  assert.equal((await client.post("tools/list", {})).status, 403);
  assert.equal(await revalidate(page, "pageshow", origin + endpoint), 200);
  assert.equal(await toggle.isChecked(), false);
  await owner.select(organization);
  const originalMember = upstream.member;
  upstream.member = exampleId(50);
  assert.equal((await client.post("tools/list", {})).status, 403);
  upstream.member = originalMember;
  upstream.user = exampleId(51);
  assert.equal((await client.post("tools/list", {})).status, 503);
  upstream.user = env.SOLIDTIME_USER_ID;
  upstream.fail = true;
  assert.equal((await client.post("tools/list", {})).status, 503);
  assert.equal(await revalidate(page, "focus", origin + endpoint), 503);
  await page.getByText("MCP設定を取得できません。「接続」で組織の選択を確認してください。").waitFor();
  assert.equal(await page.getByText("架空B社 → Sky").count(), 0);
  upstream.fail = false;
  await page.getByRole("button", { name: "再試行" }).press("Enter");
  await page.getByRole("row").filter({ hasText: "テスト用集計" }).getByRole("button", { name: "許可を取り消す" }).press("Enter");
  await page.getByText(/取得済みの情報は接続先に残る/).waitFor();
  await page.getByRole("button", { name: "取得を停止" }).press("Enter");
  await page.getByText("保存しました。").waitFor();
  assert.equal((await client.post("tools/list", {})).status, 401);
  // A different OIDC owner can select the same upstream organization and member.
  const originalSubject = env.OIDC_OWNER_SUBJECT;
  env.OIDC_OWNER_SUBJECT = upstream.subject = "second-example-owner";
  f.restart(true);
  const other = await f.session(375);
  t.after(() => other.context.close());
  assert.deepEqual((await (await other.get(endpoint)).json()).connections, []);
  assert.equal((await second.post("tools/list", {})).status, 403);
  assert.equal((await (await other.get("/v1/candidates")).json()).status, "unconnected");
  env.OIDC_OWNER_SUBJECT = upstream.subject = originalSubject;
  const primary = env.SOLIDTIME_API_BASE_URL;
  env.SOLIDTIME_API_BASE_URL = f.issuer + "/secondary/api/";
  f.restart(true);
  const secondary = await f.session(375);
  t.after(() => secondary.context.close());
  await secondary.select(organization);
  assert.deepEqual((await (await secondary.get(endpoint)).json()).connections, []);
  assert.equal((await (await secondary.get("/v1/candidates")).json()).status, "unconnected");
  assert.equal((await second.post("tools/list", {})).status, 403);
  env.SOLIDTIME_API_BASE_URL = primary;
  f.restart(true);
  const restored = await f.session(Number(process.env.OWNER_WIDTH ?? 375), process.env.OWNER_SCHEME ?? "dark");
  t.after(() => restored.context.close());
  await openPage(restored.settings, "MCP連携");
  await restored.settings.getByRole("switch").press("Space");
  await restored.settings.getByRole("button", { name: "取得を停止" }).press("Enter");
  await restored.settings.getByText("保存しました。").waitFor();
  assert.equal((await second.post("tools/list", {})).status, 401);
  assert.equal(await restored.settings.getByRole("switch").isChecked(), false);
  await openPage(restored.settings, "接続");
  await organizationSelect(restored.settings).waitFor();
});
