import assert from "node:assert/strict";
import test from "node:test";
import { hang } from "../test/databases.mjs";
import { createPool } from "../database/index.ts";
import { createHash, randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { clientId, organization, otherOrganization, ownerFixture } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { checkDirectoryOutage } from "./directory-outage.mjs";
import { dispatchCases, checkDispatch } from "./grant-cases.mjs";
import { exampleExtensions, month, secondClient } from "../test/extension-fixture.mjs";

test("owner HTTP gates settings, each invocation and queued jobs against durable client scope", { timeout: hang }, async t => {
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, env, upstream } = fixture;
  upstream.clients.push({ id: secondClient, name: "Example B", is_archived: false });
  const url = new URL("postgresql://summary_demo@localhost/summary_demo");
  url.searchParams.set("host", process.env.PGHOST);
  const { config, reads, calls } = exampleExtensions();
  let app = createApp(env);
  fixture.web.on("request", getRequestListener(request => app.fetch(request)));
  const { login, request, setAddress } = ownerHttp(origin);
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
  const db = createPool({ connectionString: url.href });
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
  await t.test("an uninstalled ID is rejected before catalog, monthly data and handler access", async () => {
    const absent = item(clientId, "absent");
    const counts = () => [upstream.reads.length, reads.length, calls.length];
    const before = counts();
    const missingJob = "00000000-0000-4000-8000-000000000010";
    assert.equal((await operation("api", { ...a, Cookie: "" }, absent)).status, 401);
    assert.equal((await operation("api", { ...a, Origin: "https://elsewhere.example" }, absent)).status, 403);
    for (const offline of [false, true]) {
      upstream.fail = offline;
      assert.equal((await toggle(true, 0, a, absent)).status, 404);
      for (const surface of ["screen", "api", "job"]) assert.equal((await operation(surface, a, absent)).status, 404);
      assert.equal((await start(missingJob, a, absent)).status, 404);
      assert.deepEqual(counts(), before);
    }
    upstream.fail = false;
  });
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
  for (const invalid of ["", "-1", "1.5", "01", "2147483648"]) {
    assert.equal((await operation("screen", { ...a, "Extension-Setting-Version": invalid })).status, 400);
  }
  const beforeConflict = (await directory()).history;
  assert.equal((await operation("screen", { ...a, "Extension-Setting-Version": "0" })).status, 409);
  assert.deepEqual((await directory()).history, beforeConflict);
  assert.deepEqual([reads, calls], [[], []]);
  for (const surface of ["screen", "api"]) {
    const response = await operation(surface, { ...a, "Extension-Setting-Version": "1" });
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
  await t.test("job dispatch rechecks access after awaiting its monthly data", async () => {
    const view = await directory();
    const { id } = await (await operation("job", view.headers)).json();
    const before = calls.length;
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    config.readMonth = async (...args) => { reading.resolve(); await release.promise; return original(...args); };
    const pending = start(id, view.headers);
    try {
      await reading.promise;
      await select(otherOrganization);
    } finally {
      release.resolve();
      config.readMonth = original;
    }
    assert.equal((await pending).status, 409);
    assert.equal(calls.length, before);
    assert.deepEqual((await directory()).history, []);
    await select(organization);
    const current = await directory();
    assert.equal(current.history.find(entry => entry.id === id).state, "denied");
    assert.equal((await start(id, current.headers)).status, 409);
  });

  const handlers = config.installed[0].extension.handlers;
  const jobHandler = handlers.job;
  for (const change of ["save organization", "switch organization", "logout", "handler failure"]) {
    await t.test(`job claim survives ${change} while the handler is active`, async () => {
      const view = await directory();
      const { id } = await (await operation("job", view.headers)).json();
      const before = calls.length;
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      handlers.job = async context => {
        const result = jobHandler(context);
        entered.resolve();
        await release.promise;
        if (change === "handler failure") throw new Error("Example job failed");
        return result;
      };
      const pending = start(id, view.headers);
      try {
        await entered.promise;
        assert.equal((await directory()).history.find(entry => entry.id === id).state, "running");
        assert.equal((await start(id, view.headers)).status, 409);
        if (change === "logout") {
          assert.equal((await request("/auth/logout", "POST")).status, 204);
        } else if (change !== "handler failure") {
          await select(change === "switch organization" ? otherOrganization : organization);
        }
      } finally {
        release.resolve();
        handlers.job = jobHandler;
      }
      const response = await pending;
      assert.equal(response.status, change === "logout" ? 401 : change === "handler failure" ? 503 : 409);
      assert.doesNotMatch(await response.text(), /実績|60 秒/);
      if (change === "logout") {
        assert.equal((await request(base)).status, 401);
        await login();
      } else if (change === "switch organization") {
        assert.deepEqual((await directory()).history, []);
        await select(organization);
      }
      const current = await directory();
      assert.equal(current.history.find(entry => entry.id === id).state, change === "handler failure" ? "failed" : "completed");
      assert.equal((await start(id, current.headers)).status, 409);
      assert.equal(calls.length, before + 1);
    });
  }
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
  setAddress("http://127.0.0.1:" + port);
  assert.equal((await request(base)).status, 401);
  await login();
  const restored = await directory();
  assert.deepEqual(restored.extensions, retained.extensions);
  assert.deepEqual(restored.history, retained.history);
  assert.equal((await toggle(false, 5, a)).status, 409);
  assert.equal((await start(survivingJob.id, restored.headers)).status, 200);

  setAddress(origin);
  await t.test("provider-assigned login cannot use the fixed owner's existing grants or device", async () => {
    restart();
    await login();
    const saved = await directory();
    const before = { reads: upstream.reads.length, calls: calls.length };
    restart({ OIDC_ACCESS_MODE: "provider-assigned", OIDC_OWNER_SUBJECT: undefined });
    upstream.subject = "new-assigned-user";
    await login();
    assert.deepEqual(await (await request("/v1/settings")).json(), { organizations: [], organizationId: null });
    assert.equal((await request(base)).status, 403);
    assert.equal((await operation("api", saved.headers)).status, 403);
    assert.equal((await request("/v1/device-events", "POST", batch, device)).status, 401);
    assert.deepEqual({ reads: upstream.reads.length, calls: calls.length }, before);

    upstream.subject = env.OIDC_OWNER_SUBJECT;
    restart();
    await login();
    const current = await directory();
    assert.deepEqual(current.extensions, saved.extensions);
    assert.deepEqual(current.history, saved.history);
  });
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

test("one screen grant outage preserves editable settings and durable client history", checkDirectoryOutage);

for (const scenario of dispatchCases) test(scenario.name, t => checkDispatch(t, scenario));
