import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { blocked, disposableDatabase, reached } from "../test/databases.mjs";
import { organization, otherOrganization, ownerFixture, projectId } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { registrationBudget } from "./routes.ts";
import { readScopedActivity } from "./activity.ts";
import { scopeKey, scopeOf } from "./scope.ts";
import { findCandidates } from "@project-management/domain/candidates";

const example = async name => JSON.parse(await readFile(new URL(`../../protocol/examples/v2/${name}.json`, import.meta.url), "utf8"));
const sha = text => createHash("sha256").update(text).digest();
const credential = () => randomBytes(32).toString("base64url");
const oldMigrations = ["sync/001_device_events.sql", "sync/002_candidate_scope.sql"];
const migration = new URL("./003_device_pairing.sql", import.meta.url);

async function fixture(t) {
  const { pool, url } = await disposableDatabase(t, [...oldMigrations, "sync/003_device_pairing.sql", "projects/001_project_history.sql",
    "contracts/001_monthly_contracts.sql", "mcp/001_permissions.sql"]);
  const { env, origin, web, upstream } = await ownerFixture(t, [organization, otherOrganization]);
  const errors = ["error", "warn", "log", "info"].map(name => t.mock.method(console, name, () => {}));
  const configuration = { ...env, CONTRACT_DATABASE_URL: url.href };
  const app = createApp(configuration);
  web.on("request", getRequestListener(app.fetch));
  const { login, request } = ownerHttp(origin);
  await login();
  const select = async id => assert.equal((await request("/v1/settings", "PUT", { organizationId: id })).status, 200);
  await select(organization);
  async function call(path, method, value, headers) {
    const response = await request(path, method, value, headers);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
  }
  const pair = async deviceId => {
    const { status, body } = await call("/v1/devices/pairings", "POST", deviceId ? { deviceId } : {});
    assert.equal(status, 201);
    return body;
  };
  // Device requests carry no session. Each new receiver has its own budget of registrations.
  const receiver = (target = createApp(configuration)) => async (path, value, token, headers = {}) => {
    const response = await target.request(path, { method: "POST", body: typeof value === "string" ? value : JSON.stringify(value),
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }), ...headers } });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, text, headers: response.headers };
  };
  const logged = () => JSON.stringify(errors.map(mock => mock.mock.calls.map(c => c.arguments.map(String))));
  return { pool, url, origin, request, call, pair, select, receiver, upstream, logged };
}

const registration = (code, secret, changed) => ({ protocolVersion: 2, code, credentialSha256: sha(secret).toString("hex"),
  name: "作業用PC", platform: "windows", ...changed });
const invalidCode = { protocolVersion: 2, code: "codeInvalid" };
const interval = (position, minute, workspace = "example.test/demo/site-a") => ({ eventId: "interval-" + position, position,
  start: `2026-02-02T00:${String(minute).padStart(2, "0")}:00Z`, end: `2026-02-02T00:${String(minute + 1).padStart(2, "0")}:00Z`, workspace });

test("an existing database keeps its devices and events through the migration", async t => {
  const { pool, url } = await disposableDatabase(t, oldMigrations);
  const secret = credential();
  await pool.query(`INSERT INTO sync_devices (device_id, credential_digest, received_through) VALUES ('unscoped', $1, 2)`, [sha(secret)]);
  await pool.query(`INSERT INTO sync_devices (device_id, credential_digest, owner_issuer, owner_subject, connection_id, organization_id,
    user_id, member_id, display_number, revoked_at) VALUES ('scoped', $1, 'i', 's', 'c', 'o', 'u', 'm', 4, now())`, [sha(credential())]);
  await pool.query(`INSERT INTO device_events (device_id, position, event_id, captured_at) VALUES
    ('unscoped', 1, 'a', '2025-12-01T00:00:00Z'), ('unscoped', 2, 'b', '0001-01-01T00:00:00Z'), ('scoped', 3, 'a', '2025-12-01T00:00:00Z')`);
  const read = async () => [(await pool.query(`SELECT device_id, credential_digest, expires_at, revoked_at, received_through, owner_issuer,
    owner_subject, connection_id, organization_id, user_id, member_id, display_number FROM sync_devices ORDER BY 1`)).rows,
    (await pool.query("SELECT device_id, position, event_id, captured_at FROM device_events ORDER BY 1, 2")).rows];
  const before = await read();
  await pool.query(await readFile(migration, "utf8"));
  assert.deepEqual(await read(), before);
  assert.equal((await pool.query("SELECT 1 FROM device_events WHERE ended_at IS NOT NULL OR workspace IS NOT NULL")).rowCount, 0);
  await assert.rejects(pool.query("UPDATE sync_devices SET member_id = 'other' WHERE device_id = 'scoped'"), /immutable/);

  const app = createApp({ CONTRACT_DATABASE_URL: url.href });
  const send = events => app.request("/v1/device-events", { method: "POST", headers: { "Content-Type": "application/json",
    Authorization: "Bearer " + secret }, body: JSON.stringify({ deviceId: "unscoped", ...events }) });
  const old = { eventId: "b", position: 2, capturedAt: "0001-01-01T00:00:00Z" };
  assert.deepEqual(await (await send({ protocolVersion: 1, events: [old] })).json(), { protocolVersion: 1, deviceId: "unscoped", receivedThrough: 2 });
  assert.deepEqual(await (await send({ protocolVersion: 2, events: [interval(3, 1)] })).json(), { protocolVersion: 2, deviceId: "unscoped", receivedThrough: 3 });
});

test("version 2 batches follow the published examples on the sequence of version 1", async t => {
  const { pool, receiver } = await fixture(t);
  const post = receiver();
  let index = 0;
  async function device() {
    const secret = credential();
    const deviceId = "published-" + index++;
    await pool.query("INSERT INTO sync_devices (device_id, credential_digest) VALUES ($1, $2)", [deviceId, sha(secret)]);
    const own = value => value && typeof value === "object" && "deviceId" in value ? { ...value, deviceId } : value;
    const stored = async () => (await pool.query("SELECT count(*)::int AS n FROM device_events WHERE device_id = $1", [deviceId])).rows[0].n;
    return { deviceId, stored, own, async expect(request, status, response) {
      const reply = await post("/v1/device-events", own(request), secret);
      assert.deepEqual([reply.status, reply.body], [status, own(response)], JSON.stringify(request).slice(0, 300));
    } };
  }
  const retry = await example("retry");
  const lost = await device();
  await lost.expect({ ...retry.request, events: retry.request.events.slice(0, retry.disconnectAfter) }, 200, { ...retry.response, receivedThrough: 2 });
  for (let i = 0; i < 2; i++) await lost.expect(retry.retry, 200, retry.response);
  assert.equal(await lost.stored(), 3);

  const mixed = await example("after-v1");
  const upgraded = await device();
  await upgraded.expect(mixed.v1Request, 200, mixed.v1Response);
  await upgraded.expect(mixed.request, 200, mixed.response);
  await upgraded.expect(mixed.conflictingRequest, 409, mixed.conflictResponse);
  await upgraded.expect(mixed.v1Request, 200, { ...mixed.v1Response, receivedThrough: 3 });

  const conflict = await example("conflict");
  const kept = await device();
  await kept.expect(conflict.original, 200, { ...retry.response, receivedThrough: 1 });
  for (const request of conflict.requests) await kept.expect(request, 409, conflict.response);
  assert.equal(await kept.stored(), 1);
  const [seen] = (await pool.query("SELECT workspace, first_capture, latest_capture FROM device_workspaces WHERE device_id = $1", [kept.deviceId])).rows;
  const [first] = conflict.original.events;
  assert.deepEqual(seen, { workspace: first.workspace, first_capture: first.start, latest_capture: first.end });

  const invalid = await example("invalid");
  const unsupported = await example("unsupported-version");
  const strict = await device();
  for (const request of invalid.requests) await strict.expect(request, 400, invalid.response);
  for (const request of unsupported.requests) await strict.expect(request, 422, unsupported.response);
  const many = length => ({ ...retry.request, events: Array.from({ length }, (_, i) => ({ ...first, eventId: "many-" + i, position: i + 1 })) });
  await strict.expect(many(501), 400, invalid.response);
  const large = JSON.stringify(strict.own(many(500)));
  const padded = bytes => large + " ".repeat(bytes - Buffer.byteLength(large));
  await strict.expect(padded(512 * 1024 + 1), 400, invalid.response);
  assert.equal(await strict.stored(), 0);
  await strict.expect(padded(512 * 1024), 200, { ...retry.response, receivedThrough: 500 });
  for (const request of invalid.accepted) await (await device()).expect(request, 200, { ...retry.response, receivedThrough: 1 });

  // A refused credential is told in the version of the request, or in version 1 when it cannot be read.
  const expired = await example("expired");
  for (const [request, version] of [[expired.request, 2], [mixed.v1Request, 1], ["{", 1], [{ ...expired.request, padding: "x".repeat(600 * 1024) }, 1]]) {
    const { status, body } = await post("/v1/device-events", request, credential());
    assert.deepEqual([status, body], [401, { ...expired.response, protocolVersion: version }]);
  }
});

test("a code registers one device, and a lost reply is recovered by the same request", async t => {
  const { pool, call, pair, receiver, logged } = await fixture(t);
  const post = receiver();
  const secret = credential();
  const asked = Date.now();
  const { code, expiresAt } = await pair();
  // Whole seconds of the database, somewhere between the request and its answer.
  const between = (from, until, length) => { const made = Date.parse(until) - length; assert.ok(made > from - 1000 && made <= Date.now(), until); };
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
  between(asked, expiresAt, 600_000);
  const plain = code.replaceAll("-", "");
  const { rows: [saved] } = await pool.query("SELECT * FROM device_pairings");
  assert.deepEqual(saved.code_digest, sha(plain));
  assert.ok(!JSON.stringify(saved).includes(plain));

  const request = registration(code, secret);
  const registering = Date.now();
  const created = await post("/v1/device-registrations", request);
  assert.equal(created.status, 201);
  const { deviceId, expiresAt: until, ...rest } = created.body;
  assert.deepEqual(rest, { protocolVersion: 2, number: 1, receivedThrough: 0 });
  between(registering, until, 365 * 86400_000);
  const typed = { ...request, code: " " + plain.toLowerCase().replaceAll("0", "o").replaceAll("1", "l") + " " };
  for (const replay of [request, typed]) {
    const again = await post("/v1/device-registrations", replay);
    assert.deepEqual([again.status, again.body], [200, created.body]);
  }

  assert.equal((await post("/v1/device-events", { protocolVersion: 2, deviceId, events: [interval(1, 1), interval(2, 2)] }, secret)).status, 200);
  assert.deepEqual((await post("/v1/device-registrations", request)).body, { ...created.body, receivedThrough: 2 });

  const refused = [registration(code, credential()), registration("0000-0000-0000-0000-0000", secret), registration("7K3M-9QRT", secret)];
  await pool.query("UPDATE device_pairings SET expires_at = clock_timestamp()");
  refused.push(request);
  const { code: fresh } = await pair();
  refused.push(registration(fresh, secret)); // A credential in use cannot become a second device.
  const replies = [];
  for (const body of refused) replies.push(await post("/v1/device-registrations", body));
  for (const reply of replies) assert.deepEqual([reply.status, reply.body], [410, invalidCode]);
  assert.equal(new Set(replies.map(reply => reply.text)).size, 1);

  const second = await post("/v1/device-registrations", registration(fresh, credential(), { name: " ノートPC ", platform: "macos" }));
  assert.deepEqual([second.status, second.body.number], [201, 2]);
  assert.deepEqual(await post("/v1/device-status", { protocolVersion: 2, deviceId, appVersion: "0.9.0", pending: 12 }, secret)
    .then(r => [r.status, r.body]), [200, { protocolVersion: 2, receivedThrough: 2 }]);
  const { body: { devices } } = await call("/v1/devices");
  assert.deepEqual(devices.map(d => [d.number, d.name, d.platform, d.appVersion, d.pending, d.latestCapture, d.revokedAt]),
    [[1, "作業用PC", "windows", "0.9.0", 12, "2026-02-02T00:03:00Z", null], [2, "ノートPC", "macos", null, null, null, null]]);
  assert.equal(devices[0].expiresAt, until);
  for (const text of [logged(), JSON.stringify(devices)]) {
    for (const value of [plain, code, secret, request.credentialSha256]) assert.ok(!text.includes(value));
  }
});

test("a new code replaces the unused one, and a code is valid until the second it expires", async t => {
  const { pool, pair, receiver } = await fixture(t);
  const post = receiver();
  const old = await pair();
  const current = await pair();
  assert.equal((await post("/v1/device-registrations", registration(old.code, credential()))).status, 410);
  // Two pages asking together still leave one code.
  const both = await Promise.all([pair(), pair(), pair()]);
  assert.equal((await post("/v1/device-registrations", registration(current.code, credential()))).status, 410);
  const statuses = [];
  for (const { code } of both) statuses.push((await post("/v1/device-registrations", registration(code, credential()))).status);
  assert.deepEqual(statuses.sort(), [201, 410, 410]);

  const { code } = await pair();
  const expire = async seconds => pool.query(`UPDATE device_pairings SET expires_at = clock_timestamp() + $1 * interval '1 second'
    WHERE used_digest IS NULL`, [seconds]);
  await expire(0);
  assert.equal((await post("/v1/device-registrations", registration(code, credential()))).status, 410);
  await expire(5);
  assert.equal((await post("/v1/device-registrations", registration(code, credential()))).status, 201);
});

test("concurrent requests cannot use one code for two devices", async t => {
  const { pool, pair, receiver } = await fixture(t);
  const post = receiver();
  const { code } = await pair();
  const rivals = await Promise.all(Array.from({ length: 12 }, () => post("/v1/device-registrations", registration(code, credential()))));
  assert.deepEqual(rivals.map(r => r.status).sort(), [201, ...Array(11).fill(410)]);
  const next = await pair();
  const request = registration(next.code, credential());
  const replays = await Promise.all(Array.from({ length: 12 }, () => post("/v1/device-registrations", request)));
  assert.deepEqual(replays.map(r => r.status).sort(), [...Array(11).fill(200), 201]);
  assert.equal(new Set(replays.map(r => r.text)).size, 1);
  assert.equal((await pool.query("SELECT 1 FROM sync_devices")).rowCount, 2);

  // A code waiting for its lock is judged after the wait, when it may have expired.
  const waiting = await pair();
  const gate = await pool.connect();
  await gate.query("BEGIN");
  await gate.query("UPDATE device_pairings SET expires_at = clock_timestamp() WHERE used_digest IS NULL");
  const late = post("/v1/device-registrations", registration(waiting.code, credential()));
  await reached(() => blocked(pool));
  await gate.query("COMMIT");
  gate.release();
  assert.equal((await late).status, 410);
});

test("reconnecting keeps the device and its position, and revoking ends it for good", async t => {
  const { call, pair, receiver, pool } = await fixture(t);
  const post = receiver();
  const first = credential(), second = credential();
  const { body: device } = await post("/v1/device-registrations", registration((await pair()).code, first));
  const { deviceId } = device;
  const batch = (...events) => ({ protocolVersion: 2, deviceId, events });
  assert.equal((await post("/v1/device-events", batch(interval(1, 1), interval(2, 5)), first)).body.receivedThrough, 2);
  assert.equal((await call("/v1/devices/" + deviceId, "PATCH", { name: " 机のPC " })).status, 204);
  await pool.query("UPDATE sync_devices SET expires_at = now() WHERE device_id = $1", [deviceId]);
  assert.equal((await post("/v1/device-events", batch(interval(3, 9)), first)).status, 401);

  const reply = await post("/v1/device-registrations", registration((await pair(deviceId)).code, second, { name: "別の名前" }));
  assert.equal(reply.status, 201);
  assert.deepEqual([reply.body.deviceId, reply.body.number, reply.body.receivedThrough], [deviceId, 1, 2]);
  assert.ok(reply.body.expiresAt >= device.expiresAt);
  assert.equal((await post("/v1/device-events", batch(interval(3, 9)), first)).status, 401);
  assert.equal((await post("/v1/device-events", batch(interval(2, 5), interval(3, 9)), second)).body.receivedThrough, 3);
  let [listed] = (await call("/v1/devices")).body.devices;
  assert.deepEqual([listed.name, listed.latestCapture], ["机のPC", "2026-02-02T00:10:00Z"]);

  const open = await pair(deviceId);
  // A batch in flight is saved as a whole or refused. Nothing is stored after the revocation.
  const sent = Array.from({ length: 8 }, (_, i) => post("/v1/device-events", batch(interval(4 + i, 20 + i)), second));
  const revoked = call(`/v1/devices/${deviceId}/revoke`, "POST", {});
  const accepted = (await Promise.all(sent)).filter(r => r.status === 200).length;
  assert.equal((await revoked).status, 204);
  assert.equal((await pool.query("SELECT 1 FROM device_events")).rowCount, 3 + accepted);
  assert.equal((await post("/v1/device-events", batch(interval(30, 40)), second)).status, 401);
  assert.equal((await post("/v1/device-status", { protocolVersion: 2, deviceId, appVersion: "1", pending: 0 }, second)).status, 401);
  assert.deepEqual((await post("/v1/device-registrations", registration(open.code, credential()))).body, invalidCode);
  assert.deepEqual(await call("/v1/devices/pairings", "POST", { deviceId }).then(r => [r.status, r.body]), [409, { code: "notReconnectable" }]);
  [listed] = (await call("/v1/devices")).body.devices;
  assert.ok(listed.revokedAt);
  assert.equal((await call(`/v1/devices/${deviceId}/revoke`, "POST", {})).status, 204);
  assert.equal((await call("/v1/devices")).body.devices[0].revokedAt, listed.revokedAt);
});

test("only the holder of a credential learns why it does not count any more", async t => {
  const { call, pair, receiver, pool } = await fixture(t);
  const post = receiver(), first = credential(), second = credential(), other = credential();
  const { body: { deviceId } } = await post("/v1/device-registrations", registration((await pair()).code, first));
  const { body: { deviceId: otherId } } = await post("/v1/device-registrations", registration((await pair()).code, other));
  const requests = id => ({ "/v1/device-events": { protocolVersion: 2, deviceId: id, events: [interval(1, 1)] }, "/v1/device-status": { protocolVersion: 2, deviceId: id, appVersion: "1", pending: 0 },
    "/v1/device-materials": { protocolVersion: 2, deviceId: id, items: [] }, "/v1/device-generation/claim": { protocolVersion: 2, deviceId: id, providers: ["claude"] } });
  async function refused(secret, reason, id = deviceId) {
    for (const [path, body] of Object.entries(requests(id))) {
      const reply = await post(path, body, secret);
      assert.deepEqual([reply.status, reply.body], [401, { protocolVersion: 2, code: "credentialExpired", ...(reason && { reason }) }], path);
    }
  }
  await pool.query("UPDATE sync_devices SET expires_at = now() WHERE device_id = $1", [deviceId]);
  await refused(first, "expired");
  // Version 1 allows nothing beside the code.
  const old = await post("/v1/device-events", { protocolVersion: 1, deviceId, events: [{ position: 1, eventId: "a", capturedAt: "2026-02-02T00:00:00Z" }] }, first);
  assert.deepEqual([old.status, old.body], [401, { protocolVersion: 1, code: "credentialExpired" }]);
  // Nothing for a credential nobody has, for none, and for a good one that names another device.
  for (const secret of [credential(), undefined]) await refused(secret, undefined);
  await refused(other, undefined);
  await refused(first, "expired", otherId);
  // After a reconnection the former credential belongs to nobody.
  assert.equal((await post("/v1/device-registrations", registration((await pair(deviceId)).code, second))).status, 201);
  await refused(first, undefined);
  assert.equal((await call(`/v1/devices/${deviceId}/revoke`, "POST", {})).status, 204);
  await refused(second, "revoked");
  // It cannot be connected again, also when it has expired since.
  await pool.query("UPDATE sync_devices SET expires_at = now() WHERE device_id = $1", [deviceId]);
  await refused(second, "revoked");
});

test("registrations share one budget, whatever address a request claims", async t => {
  let now = 0;
  const wait = registrationBudget(() => now, 3, 0.5);
  assert.deepEqual([wait(), wait(), wait(), wait()], [0, 0, 0, 2]);
  now = 1.9;
  assert.equal(wait(), 1);
  now = 2.1;
  assert.deepEqual([wait(), wait()], [0, 2]);

  const { receiver, pool } = await fixture(t);
  const post = receiver();
  const guess = i => post("/v1/device-registrations", registration(randomBytes(10).toString("hex"), credential()), undefined,
    { "X-Forwarded-For": "192.0.2." + i, Forwarded: "for=192.0.2." + i });
  const replies = await Promise.all(Array.from({ length: 60 }, (_, i) => guess(i)));
  const limited = replies.filter(r => r.status === 429);
  assert.ok(limited.length >= 28 && limited.length <= 30, String(limited.length));
  for (const reply of limited) {
    assert.deepEqual(reply.body, { protocolVersion: 2, code: "tooManyRequests" });
    assert.ok(Number(reply.headers.get("Retry-After")) >= 1);
  }
  assert.ok(replies.every(r => r.status === 429 || r.status === 410));
  assert.equal((await pool.query("SELECT 1 FROM sync_devices")).rowCount, 0);
});

test("malformed registrations and statuses are refused without touching a code", async t => {
  const { pair, receiver, pool } = await fixture(t);
  const invalid = await example("registration-invalid");
  const { code } = await pair();
  const post = receiver();
  for (const request of invalid.requests) {
    const body = request.code?.startsWith("7K3M") ? { ...request, code } : request;
    const reply = await post("/v1/device-registrations", body);
    assert.deepEqual([reply.status, reply.body], [400, invalid.response], JSON.stringify(request));
  }
  for (const [body, headers] of [["{", {}], [registration(code, credential(), { name: "x".repeat(3000) }), {}],
    [registration(code, credential()), { "Content-Type": "text/plain" }]]) {
    assert.equal((await post("/v1/device-registrations", body, undefined, headers)).status, 400);
  }
  assert.equal((await pool.query("SELECT 1 FROM device_pairings WHERE used_digest IS NULL")).rowCount, 1);
  const secret = credential();
  const { body: { deviceId } } = await receiver()("/v1/device-registrations", registration(code, secret));
  const status = await example("status");
  for (const request of status.invalid) {
    const reply = await post("/v1/device-status", { ...request, deviceId }, secret);
    assert.deepEqual([reply.status, reply.body], [400, status.invalidResponse]);
  }
  for (const [token, id] of [[undefined, deviceId], [credential(), deviceId], [secret, "demo-other"]]) {
    const reply = await post("/v1/device-status", { ...status.request, deviceId: id }, token);
    assert.deepEqual([reply.status, reply.body], [401, status.expiredResponse]);
  }
  await pool.query("ALTER TABLE device_pairings RENAME TO unavailable_pairings");
  assert.deepEqual(await receiver()("/v1/device-registrations", registration(code, credential())).then(r => [r.status, r.text]), [503, ""]);
  assert.deepEqual(await receiver(createApp({}))("/v1/device-registrations", registration(code, credential())).then(r => [r.status, r.text]), [503, ""]);
});

test("workspaces are assigned on the version the owner saw, within one connection", async t => {
  const { call, pair, receiver, request, select, origin, pool } = await fixture(t);
  const post = receiver();
  const secrets = [credential(), credential()];
  const ids = [];
  for (const secret of secrets) ids.push((await post("/v1/device-registrations", registration((await pair()).code, secret))).body.deviceId);
  const send = (i, ...events) => post("/v1/device-events", { protocolVersion: 2, deviceId: ids[i], events }, secrets[i]);
  assert.equal((await send(0, interval(1, 10), interval(2, 3, "メモ"))).status, 200);
  assert.equal((await send(1, interval(1, 2), interval(2, 30))).status, 200);
  const site = "example.test/demo/site-a";
  const list = async () => (await call("/v1/workspaces")).body.workspaces;
  const unset = { projectId: null, excluded: false, version: 0 };
  assert.deepEqual(await list(), [
    { workspace: site, firstCapture: "2026-02-02T00:02:00Z", latestCapture: "2026-02-02T00:31:00Z", ...unset, materials: null },
    { workspace: "メモ", firstCapture: "2026-02-02T00:03:00Z", latestCapture: "2026-02-02T00:04:00Z", ...unset, materials: null },
  ]);
  const put = value => call("/v1/workspaces", "PUT", value);
  const assigned = { workspace: site, projectId, excluded: false, version: 0 };
  const rivals = await Promise.all([assigned, { ...assigned, projectId: null, excluded: true }].map(put));
  assert.deepEqual(rivals.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(rivals.find(r => r.status === 409).body, { code: "versionConflict" });
  const winner = rivals.find(r => r.status === 200).body;
  assert.equal(winner.version, 1);
  assert.deepEqual((await list())[0].version, 1);
  assert.deepEqual((await put({ ...assigned, version: 1 })).body, { ...assigned, version: 2 });
  for (const change of [{ version: 1 }, { version: 3 }]) assert.equal((await put({ ...assigned, ...change })).status, 409);
  for (const change of [{ workspace: "unknown" }, { projectId: "unknown" }, { projectId: "" }, { excluded: null }, { version: -1 }, { version: 1.5 }, { extra: 1 }]) {
    assert.equal((await put({ ...assigned, version: 2, ...change })).status, 400, JSON.stringify(change));
  }

  // A revoked device no longer contributes, but a decision about its workspace stays visible.
  assert.equal((await call(`/v1/devices/${ids[0]}/revoke`, "POST", {})).status, 204);
  assert.deepEqual((await list()).map(w => [w.workspace, w.firstCapture, w.version]), [[site, "2026-02-02T00:02:00Z", 2]]);
  assert.equal((await call(`/v1/devices/${ids[1]}/revoke`, "POST", {})).status, 204);
  assert.deepEqual(await list(), [{ workspace: site, firstCapture: null, latestCapture: null, projectId, excluded: false, version: 2, materials: null }]);
  // Without the tables of reports there is nothing to delete.
  assert.deepEqual((await call("/v1/workspaces/delete-materials", "POST", { workspace: site })).body, { deleted: 0 });
  for (const wrong of [{}, { workspace: "" }, { workspace: 1 }, { workspace: site, all: true }]) assert.equal((await call("/v1/workspaces/delete-materials", "POST", wrong)).status, 400);

  // Another connection shares neither devices, codes' scope nor assignments.
  await select(otherOrganization);
  assert.deepEqual([(await call("/v1/devices")).body, (await call("/v1/workspaces")).body], [{ devices: [] }, { workspaces: [] }]);
  assert.equal((await put({ ...assigned, version: 2 })).status, 400);
  assert.equal((await call("/v1/devices/" + ids[0], "PATCH", { name: "x" })).status, 404);
  assert.equal((await call(`/v1/devices/${ids[0]}/revoke`, "POST", {})).status, 404);
  const { code } = await pair();
  assert.equal((await post("/v1/device-registrations", registration(code, credential()))).body.number, 1);
  await select(null);
  for (const path of ["/v1/devices", "/v1/workspaces"]) {
    assert.deepEqual(await call(path).then(r => [r.status, r.body]), [503, { code: "unconnected" }]);
  }

  // Every change needs the session, the page's own origin and JSON.
  const before = await pool.query("SELECT * FROM device_pairings");
  for (const [path, method, body] of [["/v1/devices/pairings", "POST", {}], ["/v1/devices/" + ids[0], "PATCH", { name: "x" }],
    [`/v1/devices/${ids[0]}/revoke`, "POST", {}], ["/v1/workspaces", "PUT", assigned], ["/v1/workspaces/delete-materials", "POST", { workspace: site }]]) {
    assert.equal((await request(path, method, body, { Origin: "https://other.example.test" })).status, 403);
    assert.equal((await request(path, method, body, { Cookie: "" })).status, 401);
    assert.equal((await request(path, method, body, { "Content-Type": "text/plain" })).status, 415);
  }
  assert.deepEqual((await pool.query("SELECT * FROM device_pairings")).rows, before.rows);
  assert.ok(origin);
});

test("the days of a read have the same candidates whatever range was read", async t => {
  const { pool, pair, receiver } = await fixture(t);
  const post = receiver();
  const secret = credential();
  const { body: { deviceId } } = await post("/v1/device-registrations", registration((await pair()).code, secret));
  // One project works on for six days without a pause, and another joins on the last one.
  const at = (date, time = "00:00:00") => `2025-12-${date}T${time}Z`;
  const rows = [["17", "site-a"], ["18", "site-a"], ["19", "site-a"], ["20", "site-a"], ["21", "site-a"], ["22", "site-a"], ["22", "site-b"]];
  const events = rows.map(([date, workspace], index) => ({ eventId: "day-" + index, position: index + 1, workspace, start: at(date, "15:00:00"), end: at(Number(date) + 1, "15:00:00") }));
  events.push({ eventId: "bridge", position: 8, workspace: "site-b", start: at("23", "15:29:00"), end: at("23", "15:40:00") });
  assert.equal((await post("/v1/device-events", { protocolVersion: 2, deviceId, events }, secret)).body.receivedThrough, 8);
  const { rows: [scope] } = await pool.query("SELECT * FROM sync_devices");
  const context = { connectionId: scope.connection_id, organizationId: scope.organization_id, memberId: scope.member_id,
    asOf: at("25", "03:00:00"), timeZone: "Asia/Tokyo", weekStartsOn: "monday" };
  const read = async (startDate, endDateExclusive) => {
    const activity = await readScopedActivity(pool, { issuer: scope.owner_issuer, subject: scope.owner_subject, userId: scope.user_id }, context, { startDate, endDateExclusive });
    return findCandidates(context, activity, []);
  };
  const on23 = list => list.filter(row => row.start >= at("22", "15:00:00") && row.end <= at("23", "15:00:00"));
  const expected = on23(await read("2025-12-18", "2025-12-25"));
  assert.deepEqual(expected.map(row => [row.start, row.end, row.workspaces, row.allocated]),
    [[at("22", "15:00:00"), at("23", "03:00:00"), ["site-a"], true], [at("23", "03:00:00"), at("23", "15:00:00"), ["site-b"], true]]);
  for (const range of [["2025-12-23", "2025-12-25"], ["2025-12-23", "2025-12-24"], ["2025-12-21", "2025-12-24"]]) assert.deepEqual(on23(await read(...range)), expected);
  const next = list => list.filter(row => row.start >= at("23", "15:00:00"));
  // The pause of 29 minutes after midnight is bridged although its other side belongs to the day before.
  assert.deepEqual(next(await read("2025-12-24", "2025-12-25")).map(row => [row.start, row.end]), [[at("23", "15:00:00"), at("23", "15:40:00")]]);
  assert.deepEqual(next(await read("2025-12-24", "2025-12-25")), next(await read("2025-12-18", "2025-12-25")));
});

test("a status answers after the batches which the server has begun to save", async t => {
  const { pool, pair, receiver } = await fixture(t);
  const post = receiver();
  const secret = credential();
  const { body: { deviceId } } = await post("/v1/device-registrations", registration((await pair()).code, secret));
  const send = (...events) => post("/v1/device-events", { protocolVersion: 2, deviceId, events }, secret);
  const status = () => post("/v1/device-status", { protocolVersion: 2, deviceId, appVersion: "0.9.0", pending: 1 }, secret);
  const waiting = async count => {
    await reached(() => blocked(pool), number => number === count);
  };
  assert.equal((await send(interval(1, 1))).status, 200);
  // A gap is not received yet, so the position stays before it.
  assert.equal((await send(interval(4, 20))).body.receivedThrough, 1);
  assert.deepEqual((await status()).body, { protocolVersion: 2, receivedThrough: 1 });
  const { rows: [row] } = await pool.query("SELECT * FROM sync_devices");
  const gate = await pool.connect();
  try {
    // First the batch waits for its candidates, then for its own row. The status stays behind it both times.
    for (const [position, lock] of [[2, ["SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scopeKey(scopeOf(row))]]],
      [3, ["SELECT 1 FROM sync_devices WHERE device_id = $1 FOR UPDATE", [deviceId]]]]) {
      let batch, report;
      await gate.query("BEGIN");
      try {
        await gate.query(...lock);
        batch = send(interval(position, position * 3));
        await waiting(1);
        report = status();
        await waiting(2);
      } finally {
        await gate.query("COMMIT");
      }
      const through = position === 3 ? 4 : 2;
      assert.deepEqual([(await batch).body.receivedThrough, (await report).body], [through, { protocolVersion: 2, receivedThrough: through }]);
    }
  } finally {
    gate.release();
  }
});
