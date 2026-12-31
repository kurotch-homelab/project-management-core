import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { clientId, organization, otherOrganization, projectId } from "../test/owner-fixture.ts";
import { registrationFixture } from "./fixture.mjs";

test("a read-only grant sees scoped totals and cannot submit an owner's reviewed interval", { timeout: 45_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const settings = "/v1/mcp-settings";
  async function update(value) {
    const view = await f.request(settings);
    return f.request(settings, "PUT", value, { "If-Match": view.headers.get("ETag") });
  }
  assert.equal((await update({ enabled: true })).status, 204);
  const grant = await update({ name: "集計閲覧", clients: [{ clientId, alias: "Blue" }] });
  assert.equal(grant.status, 201);
  const { token } = await grant.json();
  const headers = { Cookie: "", Authorization: "Bearer " + token, Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" };
  async function rpc(method, params) {
    const response = await f.request("/mcp", "POST", { jsonrpc: "2.0", id: 1, method, params }, headers);
    assert.equal(response.status, 200);
    return response.json();
  }
  const reviewed = await f.review();
  assert.deepEqual((await rpc("tools/list", {})).result.tools.map(tool => tool.name), ["get_work_summary", "get_client_forecast"]);
  assert.equal((await rpc("tools/call", { name: "register", arguments: reviewed })).error.code, -32602);
  for (const path of ["/v1/candidates", f.root, f.root + "/review?" + new URLSearchParams(f.target())]) {
    assert.equal((await f.request(path, "GET", undefined, headers)).status, 401);
  }
  assert.equal((await f.post(reviewed, headers)).status, 401);
  assert.deepEqual(await f.rows(), []);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.post(reviewed)).status, 200);
  const data = (await rpc("tools/call", { name: "get_work_summary", arguments: { period: "week" } })).result.structuredContent;
  const owner = (await f.summary()).periods.week;
  assert.deepEqual(data, { aliases: ["Blue"], asOf: "2025-12-24T12:00:00Z", period: "week",
    startDate: owner.startDate, endDateExclusive: owner.endDateExclusive, actualSeconds: 2,
    candidates: { status: "unattributed", seconds: null }, baselineSeconds: owner.baselineSeconds, utilizationPercent: 200 / owner.baselineSeconds });
  assert.equal(f.calls.length, 1);
});

test("owner confirmation rechecks identity, actual entries and membership before reserving an interval", { timeout: 60_000 }, async t => {
  const f = await registrationFixture(t);
  assert.deepEqual(await f.get(f.root), { enabled: false, pending: [] });
  assert.equal((await f.post({ ...f.target(), confirmation: "a".repeat(64) })).status, 403);
  f.restart(true);
  await f.login();
  const initial = await f.review();
  assert.equal((await f.post(initial, { Cookie: "" })).status, 401);
  assert.equal((await f.post(initial, { Origin: "" })).status, 403);
  assert.equal((await f.post({ ...initial, projectId })).status, 400);
  assert.equal((await f.post({ ...initial, end: f.target(5).end })).status, 409);
  const reads = () => f.upstream.reads.filter(path => path.endsWith("/time-entries")).length;
  for (const [type,billable,project] of [["work",false,projectId],["break",true,projectId],["work",true,randomUUID()]]) {
    const before = reads();
    f.upstream.entries = [{ id: randomUUID(), project_id: project, start: initial.start, end: f.target().end, type, billable }];
    assert.equal((await f.post(initial)).status, 409);
    assert.ok(reads() > before);
  }
  f.upstream.entries = [];
  await f.select(otherOrganization);
  assert.equal((await f.post(initial)).status, 409);
  await f.select(organization);
  assert.equal((await f.post(initial)).status, 409);
  const beforeChange = await f.review();
  const member = f.upstream.member;
  f.upstream.member = randomUUID();
  assert.equal((await f.post(beforeChange)).status, 409);
  f.upstream.member = member;
  await f.assign(f.companyB, 1);
  assert.equal((await f.post(beforeChange)).status, 409);
  const ready = await f.review();
  f.upstream.fail = true;
  assert.equal((await f.post(ready)).status, 503);
  f.upstream.fail = false;
  assert.deepEqual(await f.rows(), []);
  assert.equal(f.calls.length, 0);
  const before = reads();
  const concurrent = await Promise.all([f.post(ready), f.post(ready)]);
  assert.deepEqual(concurrent.map(r => r.status).sort(), [200,409]);
  assert.ok(reads() >= before + 3);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await f.rows(), [{ project_id: projectId, client_id: f.companyB, state: "confirmed" }]);
  for (const p of Object.values((await f.summary()).periods)) {
    assert.equal(p.actual.seconds, 2);
    assert.equal(p.candidates.seconds, 6);
  }
  for (const [n,mode] of [[5,"lost"],[9,"lostAfterSave"],[15,"nonbillable"],[20,"break"],[25,"unavailable"]]) {
    f.fixture.mode = mode;
    const input = await f.review(n);
    assert.equal((await f.post(input)).status, 202);
    f.upstream.fail = false;
    assert.equal((await f.post(input)).status, 409);
  }
  f.restart(true);
  await f.login();
  const history = await f.get(f.root);
  assert.equal(history.pending.length, 5);
  const blocked = await f.get(f.root + "/review?" + new URLSearchParams(f.target(5)));
  assert.deepEqual([blocked.state, blocked.options], ["pending",[]]);
  assert.equal((await f.post(ready)).status, 409);
  assert.equal(f.calls.length, 6);
  for (const p of Object.values((await f.summary()).periods)) {
    assert.equal(p.actual.seconds, 4);
    assert.equal(p.candidates.seconds, 2);
  }
  await f.select(otherOrganization);
  assert.equal((await f.get(f.root)).pending.length, 0);
});

test("organization entries from another account cannot confirm an otherwise exact registration receipt", async t => {
  const f = await registrationFixture(t);
  f.restart(true, "organization");
  await f.login();
  const reviewed = await f.review();
  f.fixture.afterReceive = () => { f.upstream.entries[0].user_id = randomUUID(); };
  const response = await f.post(reviewed);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { state: "pending" });
  assert.equal((await f.summary()).periods.today.actual.seconds, 2);
});

test("a newer revision of the same assignment cannot confirm the earlier review", { timeout: 45_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const reviewed = await f.review();
  f.fixture.afterReceive = async () => {
    await f.assign(f.companyB, 1);
    await f.assign(clientId, 2);
  };
  const receipt = await f.post(reviewed);
  assert.equal(receipt.status, 202);
  assert.deepEqual(await receipt.json(), { state: "pending" });
  const project = (await f.get("/v1/projects")).projects.find(row => row.id === projectId);
  assert.equal(project.version, 3);
  assert.deepEqual(project.periods, [{ from: "2025-12-01", untilExclusive: null, clientId }]);
  assert.deepEqual(await f.rows(), [{ project_id: projectId, client_id: clientId, state: "pending" }]);
  assert.equal((await f.post(reviewed)).status, 409);
  assert.equal(f.calls.length, 1);
});

test("an older reservation or a replacement entry cannot establish the original confirmation", { timeout: 45_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const reviewed = await f.review();
  assert.equal((await f.post(reviewed)).status, 200);
  const url = f.root + "/review?" + new URLSearchParams(f.target());
  assert.equal((await f.get(url)).state, "confirmed");
  const entry = f.upstream.entries[0];
  const original = entry.id;
  entry.id = randomUUID();
  assert.equal((await f.get(url)).state, "needsReview");
  entry.id = original;
  await f.pool.query("UPDATE candidate_registrations SET confirmed_entry_id=NULL, confirmed_project_version=NULL");
  const historical = await f.get(url);
  assert.deepEqual([historical.state, historical.options], ["needsReview", []]);
  assert.equal((await f.post(reviewed)).status, 409);
  assert.equal(f.calls.length, 1);
});
