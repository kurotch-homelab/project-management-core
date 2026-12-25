import assert from "node:assert/strict";
import { mkdir, rename, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "../src/index.ts";
import { ownerFixture } from "./owner-fixture.ts";

test("owner login requires exactly one explicit client credential", async t => {
  const { origin, env } = await ownerFixture(t);
  const { OIDC_CLIENT_SECRET: secret, ...base } = env;
  for (const credentials of [
    {}, { OIDC_CLIENT_SECRET: "" }, { OIDC_CLIENT_ASSERTION_FILE: "" },
    { OIDC_CLIENT_ASSERTION_FILE: "relative.jwt" },
    { OIDC_CLIENT_SECRET: secret, OIDC_CLIENT_ASSERTION_FILE: "/example/client.jwt" },
    { OIDC_CLIENT_SECRET: secret, OIDC_CLIENT_ASSERTION_FILE: "" },
    { OIDC_CLIENT_SECRET: "", OIDC_CLIENT_ASSERTION_FILE: "/example/client.jwt" },
  ]) {
    const app = createApp({ ...base, ...credentials });
    const response = await app.request("/auth/login", { method: "POST", headers: { Origin: origin } });
    assert.equal(response.headers.get("location"), "/?view=settings&login=unavailable");
    assert.equal((await app.request("/v1/settings")).status, 401);
  }
});

test("code exchange reads the current workload assertion and protects the owner session over HTTPS", async t => {
  const fixture = await ownerFixture(t);
  const { origin, issuer, upstream } = fixture;
  const { env, path, issue, received } = await fixture.workloadCredentials();
  const app = createApp(env);
  fixture.web.on("request", getRequestListener(app.fetch));
  const surfaces: string[] = [];
  const logs: unknown[][] = [];
  let forwarded = false;
  fixture.web.on("request", req => { if (req.url === "/unexpected-exchange") forwarded = true; });
  for (const level of ["log", "warn", "error"] as const) {
    t.mock.method(console, level, (...args: unknown[]) => logs.push(args));
  }
  fixture.provider.on("request", req => {
    surfaces.push(req.url!, JSON.stringify(req.headers));
  });
  async function request(url: string | URL, init?: RequestInit) {
    const res = await fetch(new URL(url, origin), { redirect: "manual", ...init });
    surfaces.push(res.url, JSON.stringify([...res.headers]), await res.clone().text());
    return res;
  }
  async function start() {
    const login = await request("/auth/login", { method: "POST", headers: { Origin: origin } });
    const location = new URL(login.headers.get("location")!, origin);
    assert.equal(location.origin, issuer);
    const authorized = await request(location);
    const callback = new URL(authorized.headers.get("location")!);
    const flow = login.headers.getSetCookie().find(c => c.startsWith("__Host-login="))!.split(";")[0];
    return { callback, redeem: () => request(callback, { headers: { Cookie: flow } }) };
  }
  async function denied(res: Response) {
    assert.equal(res.status, 303);
    assert.ok(res.headers.get("location") === "/?view=settings&login=denied");
    assert.ok(!res.headers.getSetCookie().some(c => c.startsWith("__Host-owner=")));
    assert.equal((await request("/v1/settings")).status, 401);
  }
  const first = await issue("first");
  const second = await issue("second");
  const secrets = [first, second, path];
  // The file can first appear after authorization, and its target can rotate
  // between authorization and callback without rebuilding the application.
  const initial = await start();
  await writeFile(path + ".a", first);
  await symlink(path + ".a", path);
  const signedIn = await initial.redeem();
  const session = signedIn.headers.getSetCookie().find(c => c.startsWith("__Host-owner="))!.split(";")[0];
  assert.equal((await request("/v1/settings", { headers: { Cookie: session } })).status, 200);
  assert.equal((await request("/auth/logout", { method: "POST", headers: { Origin: origin, Cookie: session } })).status, 204);
  assert.equal((await request("/v1/settings", { headers: { Cookie: session } })).status, 401);
  const next = await start();
  await writeFile(path + ".b", second + "\r\n");
  await symlink(path + ".b", path + ".new");
  await rename(path + ".new", path);
  assert.ok((await next.redeem()).headers.get("location") === "/?view=settings");
  assert.deepEqual(received, ["first", "second"]);

  const sent = upstream.tokenRequests;
  await unlink(path);
  await denied(await (await start()).redeem());
  await mkdir(path);
  await denied(await (await start()).redeem());
  await rmdir(path);
  const now = Math.floor(Date.now() / 1000);
  const [header, payload, signature] = first.split(".");
  for (const content of [
    "", "broken-example", "x".repeat(16 * 1024 + 1), first + "\n" + second,
    [header, "bm90LWpzb24", signature].join("."), [header, payload, "*"].join("."),
    [Buffer.from('{"alg":"none"}').toString("base64url"), payload, signature].join("."),
    await issue("expired", { exp: now }), await issue("missing", { exp: undefined }),
    await issue("long", { exp: now + 7200 }), await issue("old", { iat: now - 7200 }),
    await issue("future", { nbf: now + 120 }), await issue("incomplete", { aud: [] }),
  ]) {
    if (content) secrets.push(content);
    await writeFile(path, content);
    await denied(await (await start()).redeem());
  }
  assert.equal(upstream.tokenRequests, sent);

  // Only the authorization server can authenticate the workload binding.
  const wrongAudience = await issue("unbound", { aud: "urn:example:other" });
  secrets.push(wrongAudience);
  await writeFile(path, wrongAudience);
  await denied(await (await start()).redeem());
  assert.equal(upstream.tokenRequests, sent + 1);
  await writeFile(path, second);
  const invalidState = await start();
  invalidState.callback.searchParams.set("state", "unmatched");
  await denied(await invalidState.redeem());
  assert.equal(upstream.tokenRequests, sent + 1);
  upstream.redirectToken = true;
  await denied(await (await start()).redeem());
  assert.equal(forwarded, false);
  upstream.redirectToken = false;
  for (const invalid of ["signature", "issuer", "audience", "subject", "nonce", "expiry"]) {
    upstream.wrongKey = invalid === "signature";
    upstream.tokenIssuer = invalid === "issuer" ? "https://other.example.test" : issuer;
    upstream.tokenAudience = invalid === "audience" ? "other-app" : env.OIDC_CLIENT_ID;
    upstream.subject = invalid === "subject" ? "example-workload" : env.OIDC_OWNER_SUBJECT;
    upstream.wrongNonce = invalid === "nonce";
    upstream.ttl = invalid === "expiry" ? -120 : 3600;
    await denied(await (await start()).redeem());
  }
  const visible = surfaces.join("\n") + JSON.stringify(logs);
  for (const secret of secrets) assert.ok(!visible.includes(secret), "credential exposed");
});
