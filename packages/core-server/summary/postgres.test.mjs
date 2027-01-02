import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { ownerFixture, clientId, projectId, organization, otherOrganization } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import test from "node:test";
import { createPool } from "../database/index.ts";

async function server(t, { args = [], projects = false, startupLines = [] } = {}) {
  const trace = "./packages/extension-api/test/trace-registration.mjs";
  const child = spawn(process.execPath, ["--import", trace, "apps/server/dist/main.js", ...args], {
    env: { ...process.env, PORT: "0", PROJECTS_DEMO: projects ? "1" : "0" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "exit");
  t.after(async () => { child.kill(); await closed; });
  const lines = createInterface({ input: child.stdout });
  const output = lines[Symbol.asyncIterator]();
  for (const expected of startupLines) assert.equal((await output.next()).value, expected);
  const { value: origin } = await output.next();
  assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  return path => new URL(path, origin);
}

const example = async path => JSON.parse(await readFile(new URL("../../../spec/v1/examples/" + path + ".json", import.meta.url)));
const put = (url, body, editScope) => fetch(url("/v1/monthly-contracts"), {
  method: "PUT", headers: { "content-type": "application/json", ...(editScope ? { "Contract-Edit-Scope": editScope } : {}) }, body: JSON.stringify(body),
});
async function get(url, path, init) {
  const res = await fetch(url(path), init);
  assert.equal(res.status, 200);
  return res.json();
}

async function checkMcpBoundary(url, status) {
  assert.equal((await fetch(url("/v1/mcp-settings"))).status, status);
  assert.equal((await fetch(url("/mcp"), { method: "POST" })).status, status);
}

test("normal startup serves the Web and health without enabling the demo API", async t => {
  const url = await server(t);
  await checkMcpBoundary(url, 401);
  assert.equal(await (await fetch(url("/api/health"))).text(), "ok");
  assert.equal((await fetch(url("/"))).status, 200);
  const projects = await fetch(url("/v1/projects?demo=1"));
  assert.equal(projects.status, 401);
  for (const path of ["/v1/time-summary?demo", "/v1/monthly-contracts?month=2025-12&demo=1"]) {
    assert.equal((await fetch(url(path))).status, 401);
  }
  assert.equal((await put(url, await example("contracts/update"))).status, 401);
});

test("only explicit extension startup registers the example and serves no owner or project API", async t => {
  const startupLines = ["registered monthly-example", "screen 実績 100800 秒",
    'api {"actualSeconds":100800}', "job a 2025-12 の確認完了"];
  for (const projects of [false, true]) {
    const url = await server(t, { args: ["--extension-example"], projects, startupLines });
    await checkMcpBoundary(url, 404);
    assert.equal(await (await fetch(url("/api/health"))).text(), "ok");
    const home = await fetch(url("/"));
    assert.equal(home.status, 200);
    assert.match(await home.text(), /<meta name="demo-mode" content="extension">/);
    for (const path of ["/v1/settings", "/v1/extensions", "/v1/projects", "/v1/time-summary", "/v1/monthly-contracts?month=2025-12"]) {
      assert.equal((await fetch(url(path))).status, 404);
    }
    assert.equal((await fetch(url("/v1/device-events"), { method: "POST" })).status, 404);
    assert.equal((await fetch(url("/auth/login"), { method: "POST", redirect: "manual" })).status, 404);
  }
});

test("the standalone projects demo enables its own API without a database", async t => {
  const url = await server(t, { projects: true });
  await checkMcpBoundary(url, 404);
  assert.equal((await fetch(url("/v1/extensions"))).status, 404);
  assert.deepEqual(await get(url, "/v1/projects"), await example("projects/directory"));
  assert.equal((await fetch(url("/v1/time-summary"))).status, 404);
  assert.equal((await fetch(url("/v1/monthly-contracts?month=2025-12"))).status, 404);
});

test("two demo servers share versioned contracts in the disposable database", async t => {
  const args = ["--demo", process.env.PGHOST];
  const url = await server(t, { args });
  await checkMcpBoundary(url, 404);
  const projects = await fetch(url("/v1/projects"));
  assert.equal(projects.status, 503);
  assert.deepEqual(await projects.json(), { code: "unconnected" });
  const summary = "/v1/time-summary";
  const december = "/v1/monthly-contracts?month=2025-12";
  const november = "/v1/monthly-contracts?month=2025-11";
  assert.equal((await fetch(url("/v1/settings"))).status, 404);
  assert.equal((await fetch(url("/v1/extensions"))).status, 404);
  assert.equal((await fetch(url("/auth/login"), { method: "POST" })).status, 404);
  const initial = await get(url, summary);
  const before = await get(url, december);
  const otherMonth = await get(url, november);
  assert.deepEqual(initial, await example("summary/response"));
  assert.deepEqual(before, await example("contracts/response"));
  assert.deepEqual(otherMonth.clients.map(c => [c.actual.seconds, c.forecast.status]), [[3600, "pastMonth"], [0, "pastMonth"]]);
  const otherScope = "&connectionId=other&organizationId=other&memberId=other";
  const headers = { "X-Member-Id": "other", "X-Organization-Id": "other", "X-Connection-Id": "other" };
  assert.deepEqual(await get(url, summary + "?" + otherScope.slice(1), { headers }), initial);
  assert.deepEqual(await get(url, december + otherScope, { headers }), before);
  const update = await example("contracts/update");
  const editScope = (await fetch(url(december))).headers.get("Contract-Edit-Scope");
  assert.match(editScope, /^[0-9a-f]{64}$/);
  const save = await put(url, update, editScope);
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), await example("contracts/saved"));
  // Starting another process also checks that startup never overwrites the saved version.
  const peer = await server(t, { args, projects: true });
  assert.deepEqual(await get(peer, "/v1/projects"), await example("projects/directory"));
  const after = await get(peer, december);
  assert.deepEqual(after.clients[0], {
    ...before.clients[0], contract: { ...update, version: 2 }, neededToMinimumSeconds: 9 * 3600,
    forecast: { status: "within", seconds: 37 * 3600, differenceSeconds: 0 },
  });
  assert.deepEqual(after.clients[1], before.clients[1]);
  assert.deepEqual(await get(peer, summary), initial);
  assert.deepEqual(await get(peer, november), otherMonth);
  const stale = await put(peer, update, editScope);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "versionConflict" });

  for (const bad of [
    { ...update, minimumSeconds: update.maximumSeconds + 1 }, { ...update, minimumSeconds: 1.5 },
    { ...update, maximumSeconds: -1 }, { ...update, version: Number.MAX_SAFE_INTEGER },
    { ...update, version: 1.5 }, { ...update, clientId: "unknown" }, { ...update, month: "2025-13" },
    { ...update, memberId: "other" }, { ...update, organizationId: "other" }, { ...update, connectionId: "other" },
    { ...update, minimumSeconds: undefined }, { ...update, minimumSeconds: "37" }, [], null,
  ]) {
    const res = await put(peer, bad, editScope);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { code: "invalidInput" });
  }
  for (const query of ["", "?month=2025-12-01", "?month=2025-12&month=2026-01"]) {
    assert.equal((await fetch(url("/v1/monthly-contracts" + query))).status, 400);
  }
  for (const [type, body] of [["text/plain", JSON.stringify(update)], ["application/json", "{"]]) {
    const res = await fetch(url("/v1/monthly-contracts"), { method: "PUT", headers: { "content-type": type }, body });
    assert.equal(res.status, 400);
  }

  const create = { ...update, clientId: "b", month: "2026-01", version: 0 };
  const januaryScope = (await fetch(url("/v1/monthly-contracts?month=2026-01"))).headers.get("Contract-Edit-Scope");
  for (const version of [0, 1]) {
    const responses = await Promise.all([url, peer].map((endpoint, i) =>
      put(endpoint, { ...create, minimumSeconds: i, version }, januaryScope)));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = await responses.find(r => r.status === 200).json();
    const january = await get(url, "/v1/monthly-contracts?month=2026-01");
    assert.deepEqual(january.clients[1].contract, winner);
    assert.equal(winner.version, version + 1);
    assert.equal(january.clients[0].contract.version, 0);
  }
  assert.deepEqual(await get(peer, december), after);
  assert.deepEqual(await get(peer, november), otherMonth);
});

test("the ordinary owner routes save contracts under the selected membership in the disposable database", async t => {
  const { web, origin, env, upstream } = await ownerFixture(t, [organization, otherOrganization]);
  assert.ok(isAbsolute(process.env.PGHOST));
  const database = new URL("postgresql://summary_demo@localhost/summary_demo");
  database.searchParams.set("host", process.env.PGHOST);
  let app = createApp({ ...env, CONTRACT_DATABASE_URL: database.href });
  web.on("request", getRequestListener(request => app.fetch(request)));

  const post = { method: "POST", headers: { Origin: origin }, redirect: "manual" };
  const start = await fetch(origin + "/auth/login", post);
  const cookie = (response, name) => {
    const value = response.headers.getSetCookie().find(header => header.startsWith(name + "="));
    assert.ok(value);
    return value.split(";")[0];
  };
  const provider = await fetch(start.headers.get("location"), { redirect: "manual" });
  const done = await fetch(provider.headers.get("location"), { redirect: "manual", headers: { Cookie: cookie(start, "__Host-login") } });
  const headers = { Cookie: cookie(done, "__Host-owner"), Origin: origin, "Content-Type": "application/json" };
  const write = (path, value) => fetch(origin + path, { method: "PUT", headers, body: JSON.stringify(value) });
  assert.equal((await write("/v1/settings", { organizationId: organization })).status, 200);
  const input = { clientId, month: "2025-12", minimumSeconds: null, maximumSeconds: 7200, version: 0 };
  const scope = (await fetch(origin + "/v1/monthly-contracts?month=2025-12", { headers })).headers.get("Contract-Edit-Scope");
  const saved = await fetch(origin + "/v1/monthly-contracts", { method: "PUT", headers: { ...headers, "Contract-Edit-Scope": scope },
    body: JSON.stringify(input) });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ...input, version: 1 });
  const url = origin + "/v1/monthly-contracts?month=2025-12";
  // Exercise device credentials against the same live owner routes, membership, and saved contract.
  const db = createPool({ connectionString: database.href });
  t.after(() => db.end());
  const token = randomBytes(32).toString("base64url");
  const deviceId = "owner-route-check";
  await db.query("INSERT INTO public.sync_devices (device_id, credential_digest) VALUES ($1, $2)",
    [deviceId, createHash("sha256").update(token).digest()]);
  const deviceHeaders = { Authorization: "Bearer " + token, Origin: origin, "Content-Type": "application/json" };
  const batch = JSON.stringify({ protocolVersion: 1, deviceId, events: [
    { eventId: "example", position: 1, capturedAt: "2025-12-01T09:01:00Z" },
  ] });
  const sync = origin + "/v1/device-events";
  assert.equal((await fetch(sync, { method: "POST", headers: deviceHeaders, body: batch })).status, 200);
  assert.equal((await fetch(sync, { method: "POST", headers, body: batch })).status, 401);
  const edits = { ...input, version: 1, maximumSeconds: 3600 };
  const putHeaders = { ...deviceHeaders, "Contract-Edit-Scope": scope };
  const beforeDenied = upstream.reads.length;
  for (const path of ["/v1/settings", "/v1/time-summary", "/v1/monthly-contracts?month=2025-12"]) {
    assert.equal((await fetch(origin + path, { headers: deviceHeaders })).status, 401);
  }
  assert.equal((await fetch(url, { method: "PUT", headers: putHeaders, body: JSON.stringify(edits) })).status, 401);
  assert.equal((await fetch(origin + "/v1/settings", { method: "PUT", headers: deviceHeaders,
    body: JSON.stringify({ organizationId: null }) })).status, 401);
  assert.equal((await fetch(url, { method: "PUT", headers: { ...putHeaders, Cookie: headers.Cookie, Origin: "https://other.example.test" },
    body: JSON.stringify(edits) })).status, 403);
  assert.equal(upstream.reads.length, beforeDenied);
  assert.equal(JSON.parse(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8")), organization);
  const monthly = await (await fetch(url, { headers })).json();
  assert.equal(monthly.context.organizationId, organization);
  assert.deepEqual(monthly.clients[0].contract, { ...input, version: 1 });
  const projects = origin + "/v1/projects";
  async function directory() {
    const before = upstream.reads.length;
    const response = await fetch(projects, { headers });
    assert.equal(response.status, 200);
    assert.ok(!upstream.reads.slice(before).some(path => path.endsWith("/time-entries")));
    return response.json();
  }
  const first = await directory();
  assert.equal(first.scope.organizationId, organization);
  assert.equal(first.projects[0].id, projectId);
  const change = { scope: first.scope, projectId, from: "2025-12-01", clientId, version: 0 };
  assert.equal((await write("/v1/projects", change)).status, 204);
  assert.equal((await directory()).projects[0].version, 1);
  assert.equal((await (await fetch(url, { headers })).json()).clients[0].actual.seconds, 60);
  const beforeForbidden = upstream.reads.length;
  assert.equal((await fetch(projects, { method: "PUT", headers: { ...headers, Origin: "https://other.example.test" },
    body: JSON.stringify(change) })).status, 403);
  assert.equal(upstream.reads.length, beforeForbidden);
  assert.equal((await write("/v1/settings", { organizationId: otherOrganization })).status, 200);
  const second = await directory();
  assert.equal(second.scope.organizationId, otherOrganization);
  assert.equal(second.projects[0].version, 0);
  assert.equal((await write("/v1/projects", change)).status, 409);
  assert.equal((await directory()).projects[0].version, 0);
  const otherMonth = await (await fetch(url, { headers })).json();
  assert.equal(otherMonth.clients[0].actual.seconds, 0);
  assert.equal(otherMonth.clients[0].contract.version, 0);
  assert.equal((await write("/v1/settings", { organizationId: organization })).status, 200);
  assert.equal((await directory()).projects[0].version, 1);
  assert.equal((await fetch(origin + "/auth/logout", { method: "POST", headers })).status, 204);
  assert.equal((await fetch(url, { headers })).status, 401);

  // Switch the trusted read scope and reuse the saved selection, history and contract.
  upstream.organizationEntries = true;
  upstream.entries.push({ ...upstream.entries[0], id: crypto.randomUUID(), user_id: crypto.randomUUID() });
  app = createApp({ ...env, CONTRACT_DATABASE_URL: database.href, SOLIDTIME_ENTRY_SCOPE: "organization" });
  const owner = ownerHttp(origin);
  await owner.login();
  const expanded = await (await owner.request("/v1/monthly-contracts?month=2025-12&entryScope=member")).json();
  assert.deepEqual(expanded.clients[0].contract, monthly.clients[0].contract);
  assert.equal(expanded.clients[0].actual.seconds, 120);
  assert.deepEqual((await (await owner.request("/v1/projects")).json()).scope, first.scope);
});
