import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { createHash, randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { clientId, organization, otherOrganization, ownerFixture } from "../test/owner-fixture.ts";
import { exampleExtensions, month, secondClient } from "../test/extension-fixture.mjs";

test("owner HTTP gates settings, each invocation and queued jobs against durable client scope", { timeout: 90_000 }, async t => {
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, env, upstream } = fixture;
  upstream.clients.push({ id: secondClient, name: "Example B", is_archived: false });
  const url = new URL("postgresql://summary_demo@localhost/summary_demo");
  url.searchParams.set("host", process.env.PGHOST);
  const { config, reads, calls } = exampleExtensions();
  let address = origin;
  let app = createApp(env);
  fixture.web.on("request", getRequestListener(request => app.fetch(request)));
  let session = "";
  const cookie = (response, name) => response.headers.getSetCookie().find(h => h.startsWith(name + "="))?.split(";")[0];
  async function login() {
    const first = await fetch(address + "/auth/login", { method: "POST", redirect: "manual", headers: { Origin: origin } });
    const provider = await fetch(first.headers.get("location"), { redirect: "manual" });
    const redirect = new URL(provider.headers.get("location"));
    const callback = await fetch(address + redirect.pathname + redirect.search, {
      redirect: "manual", headers: { Cookie: cookie(first, "__Host-login") },
    });
    session = cookie(callback, "__Host-owner") ?? "";
  }
  async function request(path, method = "GET", value, headers = {}) {
    return fetch(address + path, { method, headers: { Cookie: session, Origin: origin, "Content-Type": "application/json", ...headers },
      body: value === undefined ? undefined : JSON.stringify(value) });
  }
  const base = "/v1/extensions";
  const item = (client = clientId, id = "monthly-example") => [base, client, id].join("/");
  const select = async id => assert.equal((await request("/v1/settings", "PUT", { organizationId: id })).status, 200);
  async function directory(id = clientId) {
    const response = await request(base + "?clientId=" + id);
    assert.equal(response.status, 200);
    return { ...await response.json(), headers: { "Extension-View-Scope": response.headers.get("Extension-View-Scope") } };
  }
  const toggle = (enabled, version, headers, path = item()) => request(path, "PUT", { enabled, version }, headers);
  const operation = (surface, headers, path = item(), targetMonth = month) =>
    request(path + "/" + targetMonth + "/" + surface, "POST", undefined, headers);
  const start = (id, headers, path = item()) => request(path + "/jobs/" + id + "/start", "POST", undefined, headers);
  const restart = (override = {}) => { app = createApp({ ...env, CONTRACT_DATABASE_URL: url.href, ...override }, undefined, config); };

  await login();
  assert.deepEqual(await (await request(base)).json(), { clients: [], clientId: null, extensions: [], history: [] });
  assert.equal((await toggle(true, 0, {})).status, 404);
  assert.deepEqual(upstream.reads, []);
  assert.equal((await request("/v1/settings")).status, 200);
  restart();
  assert.equal((await request(base)).status, 401);
  upstream.subject = "other";
  await login();
  assert.equal((await request(base)).status, 401);
  assert.equal((await operation("api", {})).status, 401);
  upstream.subject = env.OIDC_OWNER_SUBJECT;
  await login();
  await select(organization);
  const first = await directory();
  assert.deepEqual(first.extensions.map(e => [e.id, e.enabled, e.version, e.screenMonths]), [
    ["monthly-example", false, 0, []], ["report-example", false, 0, []],
  ]);
  assert.deepEqual(first.history, []);
  upstream.clients[1].is_archived = true;
  assert.equal((await request(base + "?clientId=" + secondClient)).status, 404);
  assert.equal((await directory()).clients.length, 1);
  upstream.clients[1].is_archived = false;
  const a = first.headers;
  const db = new Pool({ connectionString: url.href });
  t.after(() => db.end());
  const token = randomBytes(32).toString("base64url");
  const deviceId = "example-extension-device";
  await db.query("INSERT INTO public.sync_devices (device_id,credential_digest) VALUES ($1,$2)",
    [deviceId, createHash("sha256").update(token).digest()]);
  const device = { Cookie: "", Authorization: "Bearer " + token, ...a };
  const batch = { protocolVersion: 1, deviceId, events: [
    { eventId: "sample", position: 1, capturedAt: "2025-12-01T09:00:00Z" },
  ] };
  assert.equal((await request("/v1/device-events", "POST", batch, device)).status, 200);
  assert.equal((await request("/v1/device-events", "POST", batch)).status, 401);
  const beforeDevice = upstream.reads.length;
  assert.equal((await request(base, "GET", undefined, device)).status, 401);
  assert.equal((await toggle(true, 0, device)).status, 401);
  assert.equal((await operation("api", device)).status, 401);
  assert.equal(upstream.reads.length, beforeDevice);
  const b = (await directory(secondClient)).headers;
  assert.notDeepEqual(a, b);
  for (const path of [item(), item() + "/" + month + "/api", item() + "/" + month + "/job"]) {
    const method = path === item() ? "PUT" : "POST";
    for (const Origin of ["", "https://elsewhere.example"]) {
      assert.equal((await request(path, method, method === "PUT" ? { enabled: true, version: 0 } : undefined,
        { ...a, Origin })).status, 403);
    }
  }
  assert.equal((await request(base + "?clientId=unknown")).status, 404);
  assert.equal((await toggle(true, 0, a, item(clientId, "absent"))).status, 404);
  assert.equal((await operation("api", a, item(clientId, "absent"))).status, 404);
  assert.equal((await toggle(true, 0, a, item(secondClient))).status, 409);
  assert.equal((await request(item(), "PUT", { enabled: true, version: 0, name: "inject" }, a)).status, 400);
  for (const surface of ["screen", "api", "job"]) assert.equal((await operation(surface, a)).status, 403);
  assert.deepEqual((await directory()).history.map(row => row.state), ["denied", "denied", "denied"]);
  assert.deepEqual((await directory(secondClient)).history, []);
  assert.deepEqual((await Promise.all([toggle(true, 0, a), toggle(true, 0, a)])).map(r => r.status).sort(), [204, 409]);
  assert.equal((await operation("api", b, item(secondClient))).status, 403);
  assert.equal((await operation("api", a, item(), "2026-01")).status, 403);
  assert.deepEqual([reads, calls], [[], []]);
  assert.equal((await directory()).extensions[1].enabled, false);
  for (const surface of ["screen", "api"]) {
    const response = await operation(surface, a);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, "実績 60 秒");
  }
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[0].fields, ["actualSeconds"]);
  assert.deepEqual(reads[0].target, { clientId, month });
  assert.equal(reads[0].scope.organizationId, organization);
  assert.deepEqual(calls.map(c => c.data), [{ actualSeconds: 60 }, { actualSeconds: 60 }]);
  const queued = await (await operation("job", a)).json();
  assert.equal(queued.text, null);
  assert.equal((await start(queued.id, b, item(secondClient))).status, 404);
  assert.equal((await toggle(false, 1, a)).status, 204);
  assert.equal((await start(queued.id, a)).status, 403);
  assert.equal((await start(queued.id, a)).status, 409);
  assert.deepEqual([reads.length, calls.length], [2, 2]);
  assert.equal((await directory()).history.find(row => row.id === queued.id).state, "denied");
  assert.equal((await toggle(true, 2, a)).status, 204);
  const outdated = await (await operation("job", a)).json();
  assert.equal((await toggle(false, 3, a)).status, 204);
  assert.equal((await toggle(true, 4, a)).status, 204);
  assert.equal((await start(outdated.id, a)).status, 403);
  const next = await (await operation("job", a)).json();
  const simultaneous = await Promise.all([start(next.id, a), start(next.id, a)]);
  assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual([reads.length, calls.length], [3, 3]);
  const original = config.readMonth;
  config.readMonth = () => ({ clientId: secondClient, month, actualSeconds: 99 });
  assert.equal((await operation("api", a)).status, 503);
  assert.equal(calls.length, 3);
  config.readMonth = original;
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  config.readMonth = async (...args) => { paused.resolve(); await resume.promise; return original(...args); };
  const inFlight = operation("api", a);
  await paused.promise;
  await select(otherOrganization);
  resume.resolve();
  assert.equal((await inFlight).status, 409);
  assert.equal(calls.length, 3);
  await select(organization);
  config.readMonth = original;
  const survivingJob = await (await operation("job", (await directory()).headers)).json();
  const retained = await directory();
  assert.ok(retained.history.some(entry => entry.state === "failed"));
  await select(otherOrganization);
  assert.equal((await operation("api", a)).status, 409);
  const other = await directory();
  assert.equal(other.extensions[0].version, 0);
  assert.deepEqual(other.history, []);
  await select(organization);
  upstream.fail = true;
  assert.equal((await request(base)).status, 503);
  upstream.fail = false;
  const child = fork(new URL("./test-server.mjs", import.meta.url), [], { execArgv: [],
    env: { ...env, PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: fixture.certFile, CONTRACT_DATABASE_URL: url.href } });
  const stopped = once(child, "exit");
  t.after(async () => { child.kill(); await stopped; });
  const [port] = await Promise.race([once(child, "message"), stopped.then(() => { throw new Error("Fixture exited before listening"); })]);
  address = "http://127.0.0.1:" + port;
  assert.equal((await request(base)).status, 401);
  await login();
  const restored = await directory();
  assert.deepEqual(restored.extensions, retained.extensions);
  assert.deepEqual(restored.history, retained.history);
  assert.equal((await toggle(false, 5, a)).status, 409);
  assert.equal((await start(survivingJob.id, restored.headers)).status, 200);

  address = origin;
  // Reused client IDs in a different member, connection, or owner get a fresh scope.
  for (const overrides of [
    { OIDC_OWNER_SUBJECT: "new-owner" }, { SOLIDTIME_API_BASE_URL: fixture.issuer + "/secondary/api/" },
    { SOLIDTIME_USER_ID: secondClient },
  ]) {
    upstream.subject = overrides.OIDC_OWNER_SUBJECT ?? env.OIDC_OWNER_SUBJECT;
    upstream.user = overrides.SOLIDTIME_USER_ID ?? env.SOLIDTIME_USER_ID;
    restart(overrides);
    await login();
    const isolated = await directory();
    assert.equal(isolated.extensions[0].version, 0);
    assert.deepEqual(isolated.history, []);
  }
  upstream.user = env.SOLIDTIME_USER_ID;
  restart();
  await login();
  upstream.member = secondClient;
  const newMember = await directory();
  assert.equal(newMember.extensions[0].version, 0);
  assert.deepEqual(newMember.history, []);
});
