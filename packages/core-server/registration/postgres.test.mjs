import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { clientId, organization, otherOrganization, projectId } from "../test/owner-fixture.ts";
import { scopeKey } from "../sync/scope.ts";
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

test("intervals with a workspace become candidates which register on the assigned project", { timeout: 45_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const body = async (path, method, value, headers) => {
    const response = await f.request(path, method, value, headers);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const credential = randomUUID().replaceAll("-", "") + "-example-01";
  const { body: { code } } = await body("/v1/devices/pairings", "POST", {});
  const { status, body: { deviceId, number } } = await body("/v1/device-registrations", "POST", { protocolVersion: 2, code,
    credentialSha256: createHash("sha256").update(credential).digest("hex"), name: "作業用PC", platform: "macos" }, { Cookie: "", Origin: "" });
  assert.deepEqual([status, number], [201, 3]);
  const at = time => `2025-12-24T${time}Z`;
  const event = (position, start, end, workspace) => ({ eventId: "interval-" + position, position, start: at(start), end: at(end), workspace });
  const sent = await body("/v1/device-events", "POST", { protocolVersion: 2, deviceId, events: [
    event(1, "01:02:00", "01:42:00", "site-a"), event(2, "01:10:00", "01:30:00", "site-b"), event(3, "01:50:00", "02:00:00", "site-a"),
    event(4, "03:00:00", "04:00:00", "private"), event(5, "08:59:50", "09:03:00", "site-a"), event(6, "11:20:00", "13:00:00", "site-a"),
  ] }, { Cookie: "", Origin: "", Authorization: "Bearer " + credential });
  assert.equal(sent.status, 200);
  const today = async () => (await f.get("/v1/candidates")).periods.today;
  const brief = ({ intervals }) => intervals.map(row => [row.start.slice(11, 19), row.end.slice(11, 19), row.workspaces.join(), row.projectId, row.allocated, row.open]);

  // The samples of the version 1 devices from 09:00:01 stay only where no workspace covers them.
  const first = await today();
  assert.deepEqual(brief(first), [
    ["11:18:00", "12:00:00", "site-a", null, false, true],
    ["08:57:50", "09:03:00", "site-a", null, false, false],
    ["02:58:00", "04:00:00", "private", null, false, false],
    ["01:42:51", "02:00:00", "site-b", null, true, false],
    ["01:00:00", "01:42:51", "site-a", null, true, false],
  ]);
  assert.equal(first.seconds, first.intervals.reduce((sum, row) => sum + row.seconds, 0));
  assert.equal((await f.get("/v1/time-summary")).periods.today.candidates.seconds, first.seconds);
  assert.ok(!JSON.stringify(await f.get("/v1/time-summary")).includes("site-a"));

  const save = (workspace, values) => body("/v1/workspaces", "PUT", { workspace, projectId: null, excluded: false, version: 0, ...values });
  const saved = await Promise.all([save("private", { excluded: true }), save("site-a", { projectId }), save("site-b", { projectId })]);
  assert.deepEqual(saved.map(r => r.status), [200, 200, 200]);
  const second = await today();
  assert.deepEqual(brief(second), [
    ["11:18:00", "12:00:00", "site-a", projectId, false, true],
    ["08:57:50", "09:03:00", "site-a", projectId, false, false],
    ["01:00:00", "02:00:00", "site-a,site-b", projectId, false, false],
  ]);

  const target = ({ start, end }) => ({ period: "today", start, end });
  const review = row => body(f.root + "/review?" + new URLSearchParams(target(row)));
  assert.equal((await review(second.intervals[0])).status, 409); // Still open.
  const [, , work] = second.intervals;
  const { confirmation } = (await review(work)).body.options.find(option => option.id === projectId);
  // A later exclusion withdraws what the owner had reviewed.
  assert.equal((await save("site-b", { excluded: true, projectId, version: 1 })).status, 200);
  assert.equal((await save("site-a", { excluded: true, projectId, version: 1 })).status, 200);
  assert.equal((await f.post({ ...target(work), confirmation })).status, 409);
  assert.equal(f.calls.length, 0);
  assert.equal((await save("site-a", { projectId, version: 2 })).status, 200);
  assert.equal((await save("site-b", { projectId, version: 2 })).status, 200);
  const done = await f.post({ ...target(work), confirmation });
  assert.deepEqual([done.status, await done.json()], [200, { state: "confirmed" }]);
  assert.deepEqual(brief(await today()), brief(second).slice(0, 2));

  // Revoking the device removes its records. The samples of the others return.
  assert.equal((await body(`/v1/devices/${deviceId}/revoke`, "POST", {})).status, 204);
  const left = await today();
  assert.ok(left.intervals.length > 0 && left.intervals.every(row => row.seconds <= 2 && !row.workspaces.length));
});

test("a confirmation ends when the workspace, its project or the sharing of the candidate changes", { timeout: 45_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const json = async (...request) => (await f.request(...request)).json();
  const credential = randomUUID().replaceAll("-", "") + "-example-02";
  const { code } = await json("/v1/devices/pairings", "POST", {});
  const { deviceId } = await json("/v1/device-registrations", "POST", { protocolVersion: 2, code, name: "作業用PC", platform: "windows",
    credentialSha256: createHash("sha256").update(credential).digest("hex") });
  let position = 0;
  const send = async (workspace, start, end) => assert.equal((await f.request("/v1/device-events", "POST", { protocolVersion: 2, deviceId,
    events: [{ eventId: "interval-" + ++position, position, workspace, start: `2025-12-24T${start}Z`, end: `2025-12-24T${end}Z` }] },
    { Authorization: "Bearer " + credential })).status, 200);
  let version = 0;
  const assign = async project => {
    assert.equal((await f.request("/v1/workspaces", "PUT", { workspace: "site-a", projectId: project, excluded: false, version: version++ })).status, 200);
  };
  const selected = { period: "today", start: "2025-12-24T01:00:00Z", end: "2025-12-24T02:00:00Z" };
  const review = () => json(f.root + "/review?" + new URLSearchParams(selected));
  const confirm = ({ options }) => f.post({ ...selected, confirmation: options.find(option => option.id === projectId).confirmation });
  await send("site-a", "01:02:00", "02:00:00");
  await assign(projectId);
  const assigned = await review();
  assert.deepEqual(assigned.candidate, { workspaces: ["site-a"], projectId, allocated: false });

  // The time of the candidate stays the same, but it is no longer suggested for the project.
  await assign(null);
  assert.equal((await confirm(assigned)).status, 409);
  const unassigned = await review();
  assert.deepEqual(unassigned.candidate, { workspaces: ["site-a"], projectId: null, allocated: false });
  await assign(projectId);
  assert.equal((await confirm(unassigned)).status, 409);

  // A change which wins the lock first is seen by the confirmation waiting for it.
  const gate = await f.pool.connect();
  const change = async (sql, values) => {
    const current = await review();
    await gate.query("BEGIN");
    await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scopeKey({ ...f.scope, issuer: f.issuer, subject: "example-owner" })]);
    const waiting = confirm(current);
    for (let tries = 0; ; tries++) {
      const { rows } = await f.pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      if (rows.length) break;
      assert.ok(tries < 200, "The confirmation waits for the lock");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await gate.query(sql, values);
    await gate.query("COMMIT");
    assert.equal((await waiting).status, 409);
    assert.deepEqual(await f.rows(), []);
  };
  try {
    await change("UPDATE workspace_assignments SET project_id = NULL");
    await gate.query("UPDATE workspace_assignments SET project_id = $1", [projectId]);
    await change("UPDATE sync_devices SET revoked_at = now() WHERE device_id = $1", [deviceId]);
    await gate.query("UPDATE sync_devices SET revoked_at = NULL WHERE device_id = $1", [deviceId]);
  } finally {
    gate.release();
  }
  assert.equal(f.calls.length, 0);

  // Another project in the same hour shares it out. A new record of the same workspace changes nothing.
  const alone = await review();
  await send("site-a", "01:10:00", "01:20:00");
  assert.equal((await review()).options[0].confirmation, alone.options[0].confirmation);
  await send("site-b", "01:30:00", "01:40:00");
  assert.equal((await confirm(alone)).status, 409);
  assert.equal(f.calls.length, 0);
});

test("nothing that makes up a candidate changes between its last check and its reservation", { timeout: 60_000 }, async t => {
  const f = await registrationFixture(t);
  f.restart(true);
  await f.login();
  const json = async (...request) => (await f.request(...request)).json();
  const sha = text => createHash("sha256").update(text).digest("hex");
  const secret = () => randomUUID().replaceAll("-", "") + "-example-03";
  const pair = async deviceId => (await json("/v1/devices/pairings", "POST", deviceId ? { deviceId } : {})).code;
  const register = (code, credential) => f.request("/v1/device-registrations", "POST",
    { protocolVersion: 2, code, credentialSha256: sha(credential), name: "作業用PC", platform: "windows" });
  const at = time => `2025-12-24T${time}Z`;
  async function add() {
    const device = { credential: secret(), position: 0 };
    device.id = (await (await register(await pair(), device.credential)).json()).deviceId;
    device.send = (workspace, start, end) => f.request("/v1/device-events", "POST", { protocolVersion: 2, deviceId: device.id,
      events: [{ eventId: "interval-" + ++device.position, position: device.position, workspace, start: at(start), end: at(end) }] },
      { Authorization: "Bearer " + device.credential });
    return device;
  }
  const [main, second, third] = [await add(), await add(), await add()];
  for (const [device, ...event] of [[main, "site-a", "01:02:00", "02:00:00"], [main, "site-a", "05:02:00", "06:00:00"],
    [second, "site-b", "01:20:00", "01:40:00"], [second, "site-b", "05:20:00", "05:40:00"], [third, "site-c", "08:00:00", "08:10:00"]]) {
    assert.equal((await device.send(...event)).status, 200);
  }
  const choose = (workspace, project, version) => f.request("/v1/workspaces", "PUT", { workspace, projectId: project, excluded: false, version });
  assert.equal((await choose("site-a", projectId, 0)).status, 200);
  const expire = () => f.pool.query("UPDATE sync_devices SET expires_at = now() WHERE device_id = $1", [second.id]);
  await expire();
  const active = async () => (await f.pool.query("SELECT expires_at > now() AS active FROM sync_devices WHERE device_id = $1", [second.id])).rows[0].active;
  const hour = (start, end) => ({ period: "today", start: at(start), end: at(end) });
  const confirm = async target => {
    const { options } = await json(f.root + "/review?" + new URLSearchParams(target));
    return () => f.post({ ...target, confirmation: options.find(option => option.id === projectId).confirmation });
  };
  const waiting = async (kind, count) => {
    for (let tries = 0; ; tries++) {
      const { rows } = await f.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = $1`, [kind]);
      if (rows.length === count) return;
      assert.ok(tries < 150, `${rows.length} of ${count} requests wait for ${kind}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const gate = await f.pool.connect();
  // A failed step must not leave the lock to the end of the test.
  const held = async (lock, steps) => {
    await gate.query("BEGIN");
    try {
      await gate.query(...lock);
      await steps();
    } finally {
      await gate.query("COMMIT");
    }
  };
  let requests;

  // The confirmation has passed its last check and waits to write the reservation. Every change queues behind it.
  const first = await confirm(hour("01:00:00", "02:00:00"));
  const code = await pair(second.id);
  second.credential = secret();
  let confirmed, late;
  try {
    await held(["LOCK TABLE candidate_registrations IN SHARE MODE"], async () => {
      confirmed = first();
      await waiting("relation", 1);
      requests = [register(code, second.credential), choose("site-a", null, 1), main.send("site-d", "01:10:00", "01:50:00"),
        f.request(`/v1/devices/${third.id}/revoke`, "POST", {})];
      await waiting("advisory", requests.length);
      assert.equal(await active(), false);
      assert.equal(f.calls.length, 0);
    });
    assert.equal((await confirmed).status, 200);
    assert.deepEqual((await Promise.all(requests)).map(response => response.status), [201, 200, 200, 204]);
    assert.deepEqual(f.calls.map(({ start, end, projectId }) => [start, end, projectId]), [[at("01:00:00"), at("02:00:00"), projectId]]);

    // The other way round, a reconnection which holds the lock is seen by the confirmation behind it.
    assert.equal((await choose("site-a", projectId, 2)).status, 200);
    await expire();
    late = await confirm(hour("05:00:00", "06:00:00"));
    const again = await pair(second.id);
    second.credential = secret();
    await held(["SELECT 1 FROM sync_devices WHERE device_id = $1 FOR UPDATE", [second.id]], async () => {
      requests = [register(again, second.credential)];
      await waiting("transactionid", 1);
      requests.push(late());
      await waiting("advisory", 1);
    });
    assert.deepEqual([...(await Promise.all(requests)).map(response => response.status), f.calls.length], [201, 409, 1]);
  } finally {
    gate.release();
  }

  // All of them at once, in many orders. A deadlock would end one of them with 503.
  let version = 3;
  const reconnect = async () => {
    for (let i = 0; i < 6; i++) {
      second.credential = secret();
      const response = await register(await pair(second.id), second.credential);
      assert.equal(response.status, 201);
    }
  };
  const repeat = async (times, action) => {
    for (let i = 0; i < times; i++) {
      const response = await action(i);
      assert.ok(response.status < 500, `${action} answered ${response.status}`);
    }
  };
  await Promise.all([reconnect(), repeat(25, i => main.send("site-e", "03:00:00", `03:${10 + i}:00`)), repeat(12, () => choose("site-a", projectId, version++)),
    repeat(12, () => f.request(`/v1/devices/${third.id}/revoke`, "POST", {})), repeat(8, async () => (await confirm(hour("03:00:00", "03:10:00")).catch(() => late))()),
    repeat(8, () => late())]);
});
