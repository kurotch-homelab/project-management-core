import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { access, readFile } from "node:fs/promises";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "../src/index.ts";
import type { ContractScope } from "../contracts/index.ts";
import { clientId, organization, ownerFixture } from "./owner-fixture.ts";

test("only a verified owner can configure and read the selected solidtime membership over HTTP", async t => {
  const { web, origin, issuer, env, upstream } = await ownerFixture(t);
  const logs: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args));
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(args));
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  const scopes: ContractScope[] = [];
  let app = createApp(env, {
    async read(scope) { scopes.push(scope); return null; },
    async save(scope, input) { scopes.push(scope); return { ...input, version: input.version + 1 }; },
  });
  const update = { clientId, month: "2025-12", minimumSeconds: null, maximumSeconds: 3600, version: 0 };
  const readsFromDisk = t.mock.method(fs, "readFile");
  const settingReads = () => readsFromDisk.mock.calls.filter(call => call.arguments[0] === env.SOLIDTIME_SELECTION_FILE).length;
  web.on("request", getRequestListener(request => app.fetch(request)));
  const surfaces: string[] = [];
  async function request(path: string, init?: RequestInit) {
    const response = await fetch(new URL(path, origin), { redirect: "manual", ...init });
    surfaces.push(response.url, response.headers.get("location") ?? "", await response.clone().text(),
      ...response.headers.getSetCookie());
    return response;
  }
  function cookie(response: Response, name: string) {
    return response.headers.getSetCookie().find(value => value.startsWith(name + "="))?.split(";")[0] ?? "";
  }
  async function callback() {
    const start = await request("/auth/login", { method: "POST", headers: { Origin: origin } });
    assert.equal(start.status, 303);
    const location = start.headers.get("location")!;
    assert.equal(new URL(location).origin, issuer);
    const authorize = await request(location);
    assert.equal(authorize.status, 302);
    return { path: authorize.headers.get("location")!, flow: cookie(start, "__Host-login") };
  }
  async function login() {
    const { path, flow } = await callback();
    return request(path, { headers: { Cookie: flow } });
  }
  function save(session: string, value: unknown, source = origin) {
    return request("/v1/settings", { method: "PUT", headers: {
      Cookie: session, Origin: source, "Content-Type": "application/json",
    }, body: JSON.stringify(value) });
  }
  async function rejected(session = "") {
    for (const path of ["/v1/settings", "/v1/extensions", "/v1/projects", "/v1/time-summary", "/v1/monthly-contracts?month=2025-12"]) {
      const res = await request(path, { headers: { Cookie: session, "X-User": env.OIDC_OWNER_SUBJECT } });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    assert.equal((await save(session, { organizationId: organization })).status, 401);
    assert.equal((await request("/v1/projects", { method: "PUT", headers: { Cookie: session, Origin: origin } })).status, 401);
    assert.equal((await request("/v1/monthly-contracts", { method: "PUT", body: JSON.stringify(update),
      headers: { Cookie: session, Origin: origin, "Content-Type": "application/json" } })).status, 401);
  }

  // Logout is idempotent even without a session. Origin checking still applies.
  for (const headers of [{}, { Origin: "https://other.example.test" }] as HeadersInit[]) {
    assert.equal((await request("/auth/logout", { method: "POST", headers })).status, 403);
  }
  assert.equal((await request("/auth/logout", { method: "POST", headers: { Origin: origin } })).status, 204);
  await rejected();
  await rejected("__Host-owner=example-owner");
  const initial = await callback();
  const wrongState = new URL(initial.path);
  wrongState.searchParams.set("state", "different");
  assert.match((await request(wrongState.href, { headers: { Cookie: initial.flow } })).headers.get("location")!, /login=denied/);
  assert.match((await request(initial.path, { headers: { Cookie: initial.flow } })).headers.get("location")!, /login=denied/);
  for (const failure of ["other", "expired", "issuer", "signature", "nonce"]) {
    upstream.subject = failure === "other" ? "example-other" : env.OIDC_OWNER_SUBJECT;
    upstream.tokenIssuer = failure === "issuer" ? "https://other.example.test" : issuer;
    upstream.ttl = failure === "expired" ? -120 : 3600;
    upstream.wrongKey = failure === "signature";
    upstream.wrongNonce = failure === "nonce";
    const denied = await login();
    assert.match(denied.headers.get("location")!, /login=denied/);
    assert.equal(cookie(denied, "__Host-owner"), "");
    await rejected();
  }
  assert.deepEqual(upstream.reads, []);
  assert.equal(scopes.length, 0);
  assert.equal(settingReads(), 0);
  await assert.rejects(access(env.SOLIDTIME_SELECTION_FILE), { code: "ENOENT" });

  upstream.wrongNonce = false;
  const signedIn = await login();
  assert.equal(signedIn.headers.get("location"), "/?view=settings");
  const session = cookie(signedIn, "__Host-owner");
  assert.match(session, /^__Host-owner=.+/);
  const flags = signedIn.headers.getSetCookie().find(v => v.startsWith(session))!;
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.ok(flags.includes(flag));
  const headers = { Cookie: session };
  assert.deepEqual(await (await request("/v1/settings", { headers })).json(), { organizations: [organization], organizationId: null });

  for (const source of ["", "https://other.example.test"]) {
    assert.equal((await save(session, { organizationId: organization }, source)).status, 403);
    assert.equal((await request("/auth/logout", { method: "POST", headers: { ...headers, Origin: source } })).status, 403);
  }
  for (const value of [{ organizationId: "other" }, { organizationId: organization, apiBaseUrl: issuer }, { token: "ignored" }]) {
    assert.equal((await save(session, value)).status, 400);
  }
  assert.equal((await request("/v1/settings", { method: "PUT", headers: { ...headers, Origin: origin }, body: "{}" })).status, 415);
  assert.deepEqual(upstream.reads, []);

  upstream.user = organization;
  assert.equal((await save(session, { organizationId: organization })).status, 503);
  assert.deepEqual(upstream.reads, ["/api/users/me"]);
  upstream.user = env.SOLIDTIME_USER_ID;
  upstream.fail = true;
  assert.equal((await save(session, { organizationId: organization })).status, 503);
  upstream.fail = false;
  await assert.rejects(access(env.SOLIDTIME_SELECTION_FILE), { code: "ENOENT" });
  const saved = await save(session, { organizationId: organization });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { organizations: [organization], organizationId: organization });
  assert.equal(JSON.parse(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8")), organization);
  const summary = await request("/v1/time-summary", { headers });
  const { context, periods } = await summary.json();
  assert.equal(context.organizationId, organization);
  assert.equal(context.memberId, upstream.member);
  assert.equal(periods.today.actual.seconds, 60);
  assert.equal(periods.week.actual.seconds, 60);
  assert.equal(periods.month.actual.seconds, 60);
  assert.deepEqual(periods.today.candidates, { status: "unconnected", seconds: null });
  assert.ok(context.connectionId && context.connectionId !== env.SOLIDTIME_API_BASE_URL);
  const monthly = await request("/v1/monthly-contracts?month=2025-12&memberId=other", { headers });
  assert.equal(monthly.status, 200);
  assert.equal((await monthly.json()).clients[0].contract.clientId, clientId);
  const put = (source: string) => request("/v1/monthly-contracts", { method: "PUT",
    headers: { ...headers, Origin: source, "Content-Type": "application/json",
      "Contract-Edit-Scope": monthly.headers.get("Contract-Edit-Scope")! }, body: JSON.stringify(update) });
  const beforeForbidden = upstream.reads.length;
  assert.equal((await put("https://other.example.test")).status, 403);
  assert.equal(scopes.length, 1);
  assert.equal(upstream.reads.length, beforeForbidden);
  const written = await put(origin);
  assert.equal(written.status, 200);
  assert.deepEqual(await written.json(), { ...update, version: 1 });
  assert.deepEqual(scopes, [context, context]);
  upstream.fail = true;
  assert.equal((await request("/v1/time-summary", { headers })).status, 503);
  upstream.fail = false;
  assert.equal((await save(session, { organizationId: null })).status, 200);
  assert.equal(JSON.parse(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8")), null);

  const reads = upstream.reads.length;
  const diskReads = settingReads();
  assert.equal((await request("/auth/logout", { method: "POST", headers: { ...headers, Origin: origin } })).status, 204);
  await rejected(session);
  const current = cookie(await login(), "__Host-owner");
  assert.ok(current);
  t.mock.timers.tick(3601_000);
  await rejected(current);
  t.mock.timers.reset();
  assert.equal(scopes.length, 2);
  assert.equal(upstream.reads.length, reads);
  assert.equal(settingReads(), diskReads);

  app = createApp({ ...env, OIDC_ACCESS_MODE: "fixed-subject" });
  const dbFree = cookie(await login(), "__Host-owner");
  const dbFreeHeaders = { Cookie: dbFree, Origin: origin, "Content-Type": "application/json" };
  assert.equal((await save(dbFree, { organizationId: organization })).status, 200);
  assert.equal((await request("/v1/time-summary", { headers: dbFreeHeaders })).status, 200);
  const withoutDb = upstream.reads.length;
  for (const path of ["/v1/projects", "/v1/monthly-contracts?month=2025-12"]) {
    assert.equal((await request(path, { headers: dbFreeHeaders })).status, 503);
    assert.equal((await request(path, { method: "PUT", headers: dbFreeHeaders, body: JSON.stringify(update) })).status, 503);
  }
  assert.equal(upstream.reads.length, withoutDb);
  app = createApp({});
  await rejected(current);
  assert.match((await request("/auth/login", { method: "POST" })).headers.get("location")!, /login=unavailable/);
  assert.equal(await (await request("/api/health")).text(), "ok");
  for (const secret of [env.OIDC_CLIENT_SECRET, env.SOLIDTIME_TOKEN, "fixture-access-token"]) {
    assert.ok(!surfaces.join("\n").includes(secret));
    assert.ok(!JSON.stringify(logs).includes(secret));
  }
});
