import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { Hono } from "hono";
import { ownerAccess } from "../auth/owner.ts";
import { createApp } from "../src/index.ts";
import { organization, ownerFixture } from "./owner-fixture.ts";

const assigned = { OIDC_ACCESS_MODE: "provider-assigned", OIDC_OWNER_SUBJECT: undefined };
const login = { method: "POST", redirect: "manual" } as const;

function cookie(response: Response, name: string) {
  return response.headers.getSetCookie().find(value => value.startsWith(name + "="))?.split(";")[0] ?? "";
}

async function authorize(app: Hono, origin: string) {
  const start = await app.request("/auth/login", { ...login, headers: { Origin: origin } });
  const authorization = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const callback = new URL(authorization.headers.get("location")!);
  const headers = { Cookie: cookie(start, "__Host-login") };
  return { callback, redeem: () => app.request(callback.href, { headers }) };
}

test("only an explicit, unmixed access policy can start a login", async t => {
  const { env, origin } = await ownerFixture(t);
  for (const override of [
    { OIDC_OWNER_SUBJECT: undefined }, { OIDC_OWNER_SUBJECT: "" }, { OIDC_OWNER_SUBJECT: " " },
    { OIDC_ACCESS_MODE: "" }, { OIDC_ACCESS_MODE: "unknown" }, { OIDC_ACCESS_MODE: "provider-assigned " },
    { OIDC_ACCESS_MODE: "fixed-subject", OIDC_OWNER_SUBJECT: undefined },
    { OIDC_ACCESS_MODE: "provider-assigned" }, { ...assigned, OIDC_OWNER_SUBJECT: "" },
    { ...assigned, OIDC_CLIENT_ID: undefined }, { ...assigned, OIDC_ISSUER: undefined },
    { ...assigned, OIDC_CLIENT_SECRET: undefined },
  ]) {
    const app = createApp({ ...env, ...override });
    const start = await app.request("/auth/login", { ...login, headers: { Origin: origin } });
    assert.equal(start.headers.get("location"), "/?view=settings&login=unavailable");
    assert.equal(cookie(start, "__Host-login"), "");
    assert.equal((await app.request("/v1/settings")).status, 401);
  }
});

test("provider assignment binds each opaque session to its verified ID-token subject", async t => {
  const { env, origin, issuer, upstream } = await ownerFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const access = ownerAccess({ ...env, ...assigned });
  const app = new Hono();
  access.register(app);
  let observed: string | undefined;
  app.get("/protected", access.guard, c => {
    observed = access.session(c)?.subject;
    return c.body(null, 204);
  });
  async function signedIn(flow: Awaited<ReturnType<typeof authorize>>, subject: string) {
    const result = await flow.redeem();
    assert.equal(result.headers.get("location"), "/?view=settings");
    const session = cookie(result, "__Host-owner");
    assert.match(session, /^__Host-owner=[\w-]{43}$/);
    assert.ok(!JSON.stringify([...result.headers]).includes(subject));
    assert.equal(cookie(await flow.redeem(), "__Host-owner"), "");
    return { Cookie: session, Origin: origin };
  }
  upstream.subject = "sample-first";
  const pendingFirst = await authorize(app, origin);
  upstream.subject = "sample-second";
  const second = await signedIn(await authorize(app, origin), upstream.subject);
  const first = await signedIn(pendingFirst, "sample-first");
  assert.notEqual(first.Cookie, second.Cookie);
  for (const [headers, subject] of [[second, "sample-second"], [first, "sample-first"]] as const) {
    assert.equal((await app.request("/protected", { headers })).status, 204);
    assert.equal(observed, subject);
  }
  assert.equal((await app.request("/auth/logout", { ...login, headers: { ...first, Origin: issuer } })).status, 403);
  assert.equal((await app.request("/auth/logout", { ...login, headers: first })).status, 204);
  assert.equal((await app.request("/protected", { headers: first })).status, 401);
  assert.equal((await app.request("/protected", { headers: second })).status, 204);

  async function denied() {
    const response = await (await authorize(app, origin)).redeem();
    assert.equal(response.headers.get("location"), "/?view=settings&login=denied");
    assert.equal(cookie(response, "__Host-owner"), "");
  }
  const exchanges = upstream.tokenRequests;
  upstream.denyAssignment = true;
  await denied();
  upstream.denyAssignment = false;
  const wrong = await authorize(app, origin);
  wrong.callback.searchParams.set("state", "unmatched");
  assert.equal(cookie(await wrong.redeem(), "__Host-owner"), "");
  assert.equal(upstream.tokenRequests, exchanges);
  for (const subject of [undefined, "", "  ", "sample\n", "s".repeat(256)]) {
    upstream.subject = subject;
    await denied();
  }
  upstream.subject = "sample-third";
  for (const fault of ["signature", "issuer", "audience", "nonce", "expiry"]) {
    upstream.wrongKey = fault === "signature";
    upstream.tokenIssuer = fault === "issuer" ? origin : issuer;
    upstream.tokenAudience = fault === "audience" ? "other-client" : env.OIDC_CLIENT_ID;
    upstream.wrongNonce = fault === "nonce";
    upstream.ttl = fault === "expiry" ? -120 : 3600;
    await denied();
  }
  t.mock.timers.tick(3601_000);
  assert.equal((await app.request("/protected", { headers: second })).status, 401);
});

test("assigned sessions never open the process-wide owner's stored selection or data services", async t => {
  const { env, origin, upstream } = await ownerFixture(t);
  await writeFile(env.SOLIDTIME_SELECTION_FILE, JSON.stringify(organization));
  const config = { ...env, ...assigned };
  const app = createApp(config);
  const callback = await (await authorize(app, origin)).redeem();
  const headers = { Cookie: cookie(callback, "__Host-owner"), Origin: origin };
  assert.deepEqual(await (await app.request("/v1/settings", { headers })).json(), { organizations: [], organizationId: null });
  assert.deepEqual(await (await app.request("/v1/extensions", { headers })).json(),
    { clients: [], clientId: null, extensions: [], history: [] });
  for (const [path, method] of [
    ["/v1/settings", "PUT"], ["/v1/settings/mail", "GET"], ["/v1/settings/mail/weekly", "PUT"],
    ["/v1/projects", "GET"], ["/v1/time-summary", "GET"], ["/v1/monthly-contracts", "PUT"],
    ["/v1/candidates", "GET"], ["/v1/registration/confirm", "POST"], ["/v1/reports/sample/sample/2030-01", "POST"],
    ["/v1/extensions/sample/sample", "PUT"], ["/v1/mcp-settings", "GET"], ["/mcp", "POST"],
  ]) assert.equal((await app.request(path, { method, headers })).status, 403, method + " " + path);
  assert.equal((await app.request("/v1/device-events", { method: "POST", headers })).status, 401);
  assert.deepEqual(upstream.reads, []);
  assert.equal(await readFile(env.SOLIDTIME_SELECTION_FILE, "utf8"), JSON.stringify(organization));
  assert.equal((await createApp(config).request("/v1/settings", { headers })).status, 401);
});
