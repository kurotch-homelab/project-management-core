import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import test from "node:test";
import { Pool } from "pg";
import retry from "../../protocol/examples/retry.json" with { type: "json" };
// Frozen requests and receipts from the first published v1 (b7891a9), independent of today's schema.
import initial from "./fixtures/initial-v1.json" with { type: "json" };
import conflict from "../../protocol/examples/conflict.json" with { type: "json" };
import expired from "../../protocol/examples/expired.json" with { type: "json" };
import old from "../../protocol/examples/old-version.json" with { type: "json" };
import invalid from "../../protocol/examples/invalid.json" with { type: "json" };

const digest = token => createHash("sha256").update(token).digest();
const key = () => randomBytes(32).toString("base64url");

async function server(t, env, args = []) {
  const child = spawn(process.execPath, ["apps/server/dist/main.js", ...args], {
    env: { PORT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs += chunk; });
  const closed = once(child, "close");
  const stop = async () => { child.kill(); await closed; };
  t.after(stop);
  const lines = createInterface({ input: child.stdout });
  const { value: origin } = await lines[Symbol.asyncIterator]().next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  return { origin, stop, logs: () => logs };
}

async function post(endpoint, token, body, headers) {
  const response = await fetch(endpoint.origin + "/v1/device-events", {
    method: "POST", headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  if (token) {
    const surfaces = [text, ...response.headers.values(), endpoint.logs()];
    assert.ok(surfaces.every(value => !value.includes(token)), "Response and process logs omit the credential");
  }
  return { status: response.status, body: response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text };
}

const ok = (deviceId, receivedThrough) => ({ status: 200, body: { protocolVersion: 1, deviceId, receivedThrough } });
const denied = { status: 401, body: expired.response };
const collision = { status: 409, body: conflict.response };
const malformed = { status: 400, body: invalid.response };

test("registered devices synchronize over HTTP with the disposable PostgreSQL database", async t => {
  assert.match(process.env.PGHOST ?? "", /^\/tmp\/summary-demo-[A-Za-z0-9]+$/);
  const database = new URL("postgresql://summary_demo@localhost/summary_demo");
  database.searchParams.set("host", process.env.PGHOST);
  const db = new Pool({ connectionString: database.href });
  t.after(() => db.end());
  const env = { CONTRACT_DATABASE_URL: database.href };
  const endpoint = await server(t, env);
  async function register(id) {
    const token = key();
    await db.query("INSERT INTO public.sync_devices (device_id, credential_digest) VALUES ($1, $2)", [id, digest(token)]);
    return token;
  }
  async function stored(device) {
    const { rows } = await db.query(`SELECT event_id AS "eventId", position, captured_at AS "capturedAt"
      FROM public.device_events WHERE device_id = $1 ORDER BY position`, [device]);
    return rows.map(row => ({ ...row, position: Number(row.position) }));
  }

  await t.test("restarting after two saved events and concurrently replaying the three original IDs", async t => {
    const batch = retry.request;
    const token = await register(batch.deviceId);
    const first = await server(t, env);
    const prefix = batch.events.slice(0, retry.disconnectAfter);
    assert.deepEqual(await post(first, token, { ...batch, events: prefix }), ok(batch.deviceId, 2));
    assert.deepEqual(await stored(batch.deviceId), prefix);
    await first.stop();
    const restarted = await server(t, env);
    const replies = await Promise.all([post(restarted, token, initial.retry), post(endpoint, token, retry.retry)]);
    for (const reply of replies) assert.deepEqual(reply, { status: 200, body: initial.completeResponse });
    assert.deepEqual(await post(restarted, token, batch), ok(batch.deviceId, 3));
    assert.deepEqual(await stored(batch.deviceId), batch.events);
    // Both historical scenarios use the literal "demo-device"; the gap scenario starts with an empty registration.
    await db.query("DELETE FROM public.device_events WHERE device_id = $1", [batch.deviceId]);
    await db.query("DELETE FROM public.sync_devices WHERE device_id = $1", [batch.deviceId]);
  });

  await t.test("the initial v1 client receives matching gap and completion receipts on today's receiver", async t => {
    const deviceId = initial.laterRequest.deviceId;
    const token = await register(deviceId);
    assert.deepEqual(await post(endpoint, token, initial.laterRequest), { status: 200, body: initial.gapResponse });
    const peer = await server(t, env);
    assert.deepEqual(await post(peer, token, initial.earlierRequest), { status: 200, body: initial.completeResponse });
    assert.deepEqual(await post(endpoint, token, retry.retry), { status: 200, body: retry.response });
    assert.deepEqual(await stored(deviceId), retry.request.events);
    const other = "independent-device";
    const otherToken = await register(other);
    assert.deepEqual(await post(endpoint, otherToken, { ...initial.laterRequest, deviceId: other }), ok(other, 0));
    assert.deepEqual(await stored(other), initial.laterRequest.events);
  });

  await t.test("stored or intra-batch conflicts roll back the new events and preserve the receipt", async () => {
    const deviceId = "conflict-device";
    const token = await register(deviceId);
    const batch = { ...conflict.original, deviceId };
    const [first, second, third] = retry.request.events;
    assert.deepEqual(await post(endpoint, token, batch), ok(deviceId, 1));
    for (const events of [
      conflict.request.events, [third, { ...first, position: 2 }], [second, { ...first, capturedAt: second.capturedAt }],
      [second, { ...second, eventId: third.eventId }], [third, { ...third, position: 2 }],
    ]) {
      assert.deepEqual(await post(endpoint, token, { ...batch, events }), collision);
      assert.deepEqual(await stored(deviceId), [first]);
      assert.deepEqual(await post(endpoint, token, batch), ok(deviceId, 1));
    }
    const rival = { ...second, eventId: "rival" };
    const replies = await Promise.all([second, rival].map(event =>
      post(endpoint, token, { ...batch, events: [event, event] })));
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
    assert.deepEqual(await stored(deviceId), [first, replies[0].status === 200 ? second : rival]);
  });

  await t.test("only the registered current credential can submit for its device", async () => {
    const deviceId = "rotating-device";
    const token = await register(deviceId);
    const batch = { ...expired.request, deviceId };
    const next = { ...retry.request, deviceId };
    for (const candidate of [undefined, key()]) assert.deepEqual(await post(endpoint, candidate, batch), denied);
    assert.deepEqual(await post(endpoint, token, retry.request), denied);
    assert.deepEqual(await post(endpoint, token, batch), ok(deviceId, 1));
    const replacement = key();
    await db.query("UPDATE public.sync_devices SET credential_digest = $2 WHERE device_id = $1", [deviceId, digest(replacement)]);
    assert.deepEqual(await post(endpoint, token, next), denied);
    assert.deepEqual(await post(endpoint, replacement, batch), ok(deviceId, 1));
    const firstTwo = next.events.slice(0, 2);
    assert.deepEqual(await post(endpoint, replacement, { ...next, events: firstTwo }), ok(deviceId, 2));
    await db.query("UPDATE public.sync_devices SET expires_at = now() WHERE device_id = $1", [deviceId]);
    assert.deepEqual(await post(endpoint, replacement, next), denied);
    await db.query("UPDATE public.sync_devices SET expires_at = NULL, revoked_at = now() WHERE device_id = $1", [deviceId]);
    assert.deepEqual(await post(endpoint, replacement, next), denied);
    assert.deepEqual(await stored(deviceId), firstTwo);
  });

  await t.test("version dispatch and integer validation use the original JSON number", async () => {
    const deviceId = "wire-device";
    const token = await register(deviceId);
    const raw = await readFile(new URL("../../protocol/examples/batch-validation.json", import.meta.url), "utf8");
    const examples = JSON.parse(raw, (_key, value, ctx) => typeof value === "number" ? JSON.rawJSON(ctx.source) : value);
    for (const body of [
      "{", [], {}, { ...invalid.request, deviceId }, { ...retry.request, deviceId, extra: true },
      { ...retry.request, deviceId, events: [] },
      { ...retry.request, deviceId, events: [{ ...retry.request.events[0], eventId: "two words" }] },
      { ...retry.request, deviceId, events: [{ ...retry.request.events[0], position: 0 }] },
      { ...retry.request, deviceId, protocolVersion: "1" },
      ...examples.invalid.map(b => ({ ...b, deviceId })),
    ]) assert.deepEqual(await post(endpoint, token, body), malformed);
    assert.deepEqual(await post(endpoint, token, retry.request, { "Content-Type": "text/plain" }), malformed);
    for (const body of [old.request, { protocolVersion: 2, events: null }, { protocolVersion: Number.MAX_SAFE_INTEGER }]) {
      assert.deepEqual(await post(endpoint, token, body), { status: 422, body: old.response });
    }
    assert.deepEqual(await stored(deviceId), []);
    const valid = { ...examples.valid, deviceId };
    assert.deepEqual(await post(endpoint, token, valid), ok(deviceId, 1));
    assert.deepEqual(await post(endpoint, token, JSON.parse(JSON.stringify(valid))), ok(deviceId, 1));
    assert.deepEqual((await stored(deviceId)).map(e => e.position), [1, Number.MAX_SAFE_INTEGER]);
  });

  await t.test("the ordinary DB-free server starts and explicitly selected demos have no device receiver", async t => {
    const token = await register("isolated-device");
    const batch = { ...retry.request, deviceId: "isolated-device" };
    const normal = await server(t, {});
    assert.equal(await (await fetch(normal.origin + "/api/health")).text(), "ok");
    assert.deepEqual(await post(normal, token, batch), denied);
    const projects = await server(t, { ...env, PROJECTS_DEMO: "1" });
    assert.equal((await post(projects, token, batch)).status, 404);
    const demo = await server(t, env, ["--demo", process.env.PGHOST]);
    assert.equal((await post(demo, token, batch)).status, 404);
    assert.deepEqual(await stored(batch.deviceId), []);
  });
});
