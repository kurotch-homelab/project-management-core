import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { connectionSettings } from "../auth/connection.ts";
import { organization, ownerFixture } from "./owner-fixture.ts";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "../src/index.ts";

test("a host-supplied solidtime token is read for every operation", async t => {
  const { web, origin, env, upstream } = await ownerFixture(t);
  const { SOLIDTIME_TOKEN, ...configuration } = env;
  let token: string | null = null;
  let failure = false;
  const rejected: string[] = [];
  const credential = {
    async token() {
      if (failure) throw new Error("synthetic outage " + SOLIDTIME_TOKEN);
      return token;
    },
    rejected: (value: string) => { rejected.push(value); },
  };
  const app = createApp(configuration, undefined, undefined, undefined, credential);
  web.on("request", getRequestListener(request => app.fetch(request)));
  const get = (path: string, cookie = "") => fetch(new URL(path, origin), { redirect: "manual", headers: { Cookie: cookie } });
  const cookie = (response: Response, name: string) =>
    response.headers.getSetCookie().find(value => value.startsWith(name + "="))!.split(";")[0];
  const started = await fetch(origin + "/auth/login", { method: "POST", redirect: "manual", headers: { Origin: origin } });
  const authorized = await fetch(started.headers.get("location")!, { redirect: "manual" });
  const session = cookie(await get(authorized.headers.get("location")!, cookie(started, "__Host-login")), "__Host-owner");
  const select = () => fetch(origin + "/v1/settings", { method: "PUT", body: JSON.stringify({ organizationId: organization }),
    headers: { Cookie: session, Origin: origin, "Content-Type": "application/json" } });

  // Not connected: nothing reaches solidtime and the selection cannot be verified.
  assert.equal((await select()).status, 503);
  assert.equal(upstream.reads.length, 0);
  token = SOLIDTIME_TOKEN;
  assert.equal((await select()).status, 200);
  assert.equal((await get("/v1/time-summary", session)).status, 200);

  // A withdrawn credential applies to the next request, and so does a new one.
  token = null;
  let reads = upstream.reads.length;
  assert.equal((await get("/v1/time-summary", session)).status, 503);
  assert.equal(upstream.reads.length, reads);
  assert.equal((await get("/v1/settings", session)).status, 200);
  token = SOLIDTIME_TOKEN;
  assert.equal((await get("/v1/time-summary", session)).status, 200);

  // The host learns which token solidtime refused; other failures say nothing about it.
  upstream.fail = true;
  assert.equal((await get("/v1/time-summary", session)).status, 503);
  upstream.fail = false;
  assert.deepEqual(rejected, []);
  token = "revoked-token";
  assert.equal((await get("/v1/time-summary", session)).status, 503);
  assert.deepEqual(rejected, ["revoked-token"]);
  token = SOLIDTIME_TOKEN;
  assert.equal((await get("/v1/time-summary", session)).status, 200);

  failure = true;
  reads = upstream.reads.length;
  const failed = await get("/v1/time-summary", session);
  assert.equal(failed.status, 503);
  assert.ok(!(await failed.text()).includes(SOLIDTIME_TOKEN));
  assert.equal(upstream.reads.length, reads);
});

test("entry scope comes from trusted configuration and preserves the saved connection", async t => {
  const { env } = await ownerFixture(t);
  await writeFile(env.SOLIDTIME_SELECTION_FILE, JSON.stringify(organization));
  const defaultConnection = await connectionSettings(env).selectedConnection();
  assert.equal(defaultConnection?.entryScope, "member");
  for (const entryScope of ["member", "organization"]) {
    const connection = await connectionSettings({ ...env, SOLIDTIME_ENTRY_SCOPE: entryScope }).selectedConnection();
    assert.deepEqual(connection && [connection.entryScope, connection.connectionId, connection.organizationId],
      [entryScope, defaultConnection?.connectionId, organization]);
  }
  for (const invalid of ["", "Organization", "all"]) {
    const settings = connectionSettings({ ...env, SOLIDTIME_ENTRY_SCOPE: invalid });
    assert.equal(await settings.selectedConnection(), null);
    assert.deepEqual((await settings.status()).selection.organizations, []);
  }
});

test("exactly one solidtime credential source is accepted", async t => {
  const { env } = await ownerFixture(t);
  const { SOLIDTIME_TOKEN, ...configuration } = env;
  const credential = { token: async () => SOLIDTIME_TOKEN };
  assert.deepEqual((await connectionSettings(env).status()).selection.organizations, [organization]);
  assert.deepEqual((await connectionSettings(configuration, credential).status()).selection.organizations, [organization]);
  assert.deepEqual((await connectionSettings(env, credential).status()).selection.organizations, []);
  assert.deepEqual((await connectionSettings(configuration).status()).selection.organizations, []);
});
