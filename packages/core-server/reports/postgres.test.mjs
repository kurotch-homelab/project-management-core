import "./servers.test.mjs";
import "./queue.test.mjs";
import "./review-http.test.mjs";
import "./default-source.test.mjs";
import "./generation.test.mjs";
import "./standing.test.mjs";
import "./automatic.test.mjs";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createApp } from "@project-management/core-server";
import { getRequestListener, serve } from "@hono/node-server";
import { clientId, organization, otherOrganization, ownerFixture } from "../test/owner-fixture.ts";
import { blocked } from "../test/databases.mjs";
import { ownerHttp } from "../test/owner-http.mjs";
import { month, secondClient } from "../test/extension-fixture.mjs";
import { day, extensionId, other, reportFixture, target, withDeadline } from "../test/report-fixture.mjs";

test("owner HTTP creates scoped, versioned report originals in an empty database", { timeout: 60_000 }, async t => {
  const { pool, url, config, reports, inputs, clients, history } = await reportFixture(t);
  const { env, origin, web, upstream } = await ownerFixture(t, [organization, otherOrganization]);
  clients(upstream);
  const start = () => createApp({ ...env, CONTRACT_DATABASE_URL: url.href }, undefined, config);
  let app = createApp(env);
  web.on("request", getRequestListener(req => app.fetch(req)));
  const { login, request } = ownerHttp(origin);
  const select = async id => assert.equal((await request("/v1/settings", "PUT", { organizationId: id })).status, 200);
  const directory = id => request("/v1/extensions?clientId=" + id);
  const view = async id => ({ "Extension-View-Scope": (await directory(id)).headers.get("Extension-View-Scope") });
  const toggle = (enabled, version, headers) => request("/v1/extensions/" + clientId + "/" + extensionId, "PUT", { enabled, version }, headers);
  assert.equal((await request(target + "/" + day)).status, 401);
  await login();
  assert.equal((await request(target + "/" + day)).status, 404);
  app = start();
  await login();
  await select(organization);
  await history((await (await request("/v1/projects")).json()).scope);
  let a = await view(clientId);
  let b = await view(secondClient);
  const submit = (period, id = crypto.randomUUID(), version = 1, headers = a) =>
    request(target + "/" + period, "POST", { id, settingVersion: version }, headers);
  const jobs = async (period, suffix = "") => {
    const result = await request(target + "/" + period + suffix, "GET", undefined, a);
    assert.equal(result.status, 200);
    return (await result.json()).jobs;
  };
  const result = async (period, id) => {
    for (let n = 0; n < 100; n++) {
      const [job] = await jobs(period, "?id=" + id);
      if (job?.state !== "pending") return job;
      await delay(20);
    }
    assert.fail("Job stayed pending");
  };
  assert.equal((await submit(day)).status, 403);
  assert.equal((await toggle(true, 0, a)).status, 204);
  assert.equal((await submit(day, crypto.randomUUID(), 0)).status, 409);
  assert.equal((await submit(day, crypto.randomUUID(), 1, b)).status, 409);
  assert.equal((await submit(day, crypto.randomUUID(), 1, { ...a, Cookie: "" })).status, 401);
  assert.equal((await submit(day, crypto.randomUUID(), 1, { ...a, Origin: "" })).status, 403);
  assert.equal((await submit("2025-02-30")).status, 400);
  assert.equal((await submit("2025-11")).status, 403);
  assert.equal((await request(target + "/" + day, "POST", { id: crypto.randomUUID(), settingVersion: 1, materials: [] }, a)).status, 400);
  assert.equal(inputs.length, 0);

  // A second app instance has an independent authenticated session, queue and DB pool.
  const listening = Promise.withResolvers();
  const second = serve({ fetch: start().fetch, hostname: "127.0.0.1", port: 0 }, info => listening.resolve(info.port));
  t.after(() => { second.closeAllConnections(); return new Promise(resolve => second.close(resolve)); });
  const peer = ownerHttp(origin);
  peer.setAddress("http://127.0.0.1:" + await listening.promise);
  await peer.login();
  const peerView = await peer.request("/v1/extensions?clientId=" + clientId);
  const peerHeaders = { "Extension-View-Scope": peerView.headers.get("Extension-View-Scope") };
  const peerSubmit = (id, period) => peer.request(target + "/" + period, "POST", { id, settingVersion: 1 }, peerHeaders);

  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  assert.deepEqual(await Promise.all([submit(day, ids[0]), peerSubmit(ids[0], day), submit(month, ids[1]), peerSubmit(ids[2], day)]
    .map(async res => (await res).status)), [202,202,202,202]);
  assert.equal((await peerSubmit(ids[0], month)).status, 409);
  const [daily, monthly, again] = await Promise.all([result(day, ids[0]), result(month, ids[1]), result(day, ids[2])]);
  assert.deepEqual([daily.original.version, again.original.version].sort(), [1,2]);
  const accepted = ["日報の作業", "月初の作業", "月末の作業"];
  assert.deepEqual(monthly.original, { version: 1, included: 3, excluded: 14, body: accepted.join("\n") });
  for (const job of [daily, again]) assert.deepEqual(job.original, { version: job.original.version, included: 1, excluded: 16, body: accepted[0] });
  assert.equal(inputs.length, 3);
  for (const input of inputs) {
    assert.deepEqual(Object.keys(input).sort(), ["clientId","materials","period","projects"]);
    assert.equal(input.clientId, clientId);
    assert.deepEqual(input.materials.map(m => m.text), input.period === day ? accepted.slice(0,1) : accepted);
    for (const material of input.materials) assert.deepEqual(Object.keys(material).sort(), ["end","projectId","start","text"]);
  }

  const denied = Promise.withResolvers();
  const release = Promise.withResolvers();
  const read = reports.read;
  reports.read = async (...args) => { denied.resolve(); await release.promise; return read(...args); };
  const held = crypto.randomUUID();
  const queued = crypto.randomUUID();
  const beforeDisable = inputs.length;
  let disabled;
  t.signal.addEventListener("abort", () => release.resolve(), { once: true });
  const receipt = await withDeadline(submit(day, held), "No response to the report request");
  assert.equal(receipt.status, 202);
  try {
    await withDeadline(denied.promise, "Report source was not reached");
    // The ordinary HTTP client must receive the complete receipt before generation is released.
    assert.deepEqual(await withDeadline(receipt.json(), "Report receipt did not finish"), { id: held });
    assert.equal((await submit(day, queued)).status, 202);
    // The setting waits for the input that is being read, and goes before the draft is saved.
    let answered = false;
    disabled = toggle(false, 1, a).finally(() => { answered = true; });
    while (!answered && !await blocked(pool)) await delay(10);
    assert.equal(answered, false);
  } finally { release.resolve(); }
  assert.equal((await withDeadline(disabled, "The setting waited for the report")).status, 204);
  assert.equal((await request(target + "/" + day, "GET", undefined, a)).status, 403);
  assert.equal((await toggle(true, 2, a)).status, 204);
  assert.equal((await submit(day, ids[0], 3)).status, 409);
  reports.read = read;
  for (const id of [held, queued]) assert.equal((await result(day, id)).state, "denied");
  assert.equal(inputs.length, beforeDisable + 1);
  assert.deepEqual((await result(day, ids[0])).original, daily.original);

  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  reports.read = async (...args) => { waiting.resolve(); await resume.promise; return read(...args); };
  const signedOut = crypto.randomUUID();
  const beforeLogout = inputs.length;
  assert.equal((await submit(day, signedOut, 3)).status, 202);
  try {
    await waiting.promise;
    assert.equal((await request("/auth/logout", "POST")).status, 204);
  } finally { resume.resolve(); }
  await login();
  a = await view(clientId);
  b = await view(secondClient);
  assert.equal((await result(day, signedOut)).state, "denied");
  assert.equal(inputs.length, beforeLogout);
  reports.read = read;
  const originalGrants = reports.months;
  reports.months = () => [];
  assert.equal((await request(target + "/" + month, "GET", undefined, a)).status, 403);
  assert.equal((await submit(day, crypto.randomUUID(), 3)).status, 403);
  reports.months = originalGrants;
  assert.equal((await request(other + "/" + month, "GET", undefined, b)).status, 403);
  assert.equal((await request("/v1/extensions/" + secondClient + "/" + extensionId, "PUT", { enabled: true, version: 0 }, b)).status, 204);
  const bId = crypto.randomUUID();
  assert.equal((await request(other + "/" + month, "POST", { id: bId, settingVersion: 1 }, b)).status, 202);
  let bJob;
  for (let i = 0; i < 100; i++) {
    [bJob] = (await (await request(other + "/" + month, "GET", undefined, b)).json()).jobs;
    if (bJob.state !== "pending") break;
    await delay(20);
  }
  assert.equal(bJob.original.body, "移管後の作業");
  assert.deepEqual(await jobs(month, "?id=" + bId), []);
  assert.equal((await submit(month, ids[0], 3)).status, 409);
  const revoked = crypto.randomUUID();
  reports.read = async (...args) => {
    const rows = await read(...args);
    reports.months = () => [];
    return rows;
  };
  const beforeRevocation = inputs.length;
  assert.equal((await submit(day, revoked, 3)).status, 202);
  let revokedState;
  for (let n = 0; n < 100; n++) {
    revokedState = (await pool.query("SELECT state FROM report_jobs WHERE id=$1", [revoked])).rows[0].state;
    if (revokedState !== "pending") break;
    await delay(20);
  }
  assert.equal(revokedState, "denied");
  assert.equal(inputs.length, beforeRevocation);
  reports.months = originalGrants;
  const observed = inputs.length;
  const errors = t.mock.method(console, "error", () => {});
  reports.read = () => { throw new Error("架空の素材本文"); };
  // A source that cannot be read is no failure. The request waits, says so without details, and goes on.
  const failed = crypto.randomUUID();
  assert.equal((await submit(day, failed, 3)).status, 202);
  let waits;
  for (let n = 0; n < 100 && !waits?.retry; n++) { [waits] = await jobs(day, "?id=" + failed); await delay(20); }
  assert.match(waits.retry.at, /^\d{4}-.*Z$/);
  assert.deepEqual(waits, { id: failed, state: "pending", original: null, retry: { reason: "extensionReadFailed", at: waits.retry.at } });
  assert.equal(inputs.length, observed);
  assert.equal(errors.mock.callCount(), 0);
  reports.read = read;
  assert.equal((await submit(day, failed, 3)).status, 202);
  assert.equal((await result(day, failed)).original.version, 3);
  const retry = crypto.randomUUID();
  assert.equal((await submit(day, retry, 3)).status, 202);
  assert.equal((await result(day, retry)).original.version, 4);
  await select(otherOrganization);
  assert.equal((await request(target + "/" + day, "GET", undefined, a)).status, 409);
  await select(organization);
  app = start();
  assert.equal((await request(target + "/" + month, "GET", undefined, a)).status, 401);
  await login();
  a = await view(clientId);
  assert.deepEqual(await result(month, ids[1]), monthly);
  assert.equal((await directory(clientId)).status, 200);
});
