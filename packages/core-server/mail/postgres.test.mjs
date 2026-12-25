import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { deliverOwnerSummary } from "@project-management/core-server/mail";
import { ownerFixture, organization, otherOrganization, clientId, projectId } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { mailDatabase } from "../test/databases.mjs";

const path = "/v1/settings/mail";
const asOf = "2026-01-01T00:00:00+09:00";
async function setup(t) {
  const { pool, url } = await mailDatabase(t);
  const fixture = await ownerFixture(t, [organization, otherOrganization]);
  const { origin, env, web } = fixture;
  const app = createApp({ ...env, CONTRACT_DATABASE_URL: url.href });
  web.on("request", getRequestListener(req => app.fetch(req)));
  const owner = ownerHttp(origin);
  const settings = () => owner.request(path);
  const change = async (kind, enabled, etag) => owner.request(path + "/" + kind, "PUT", { enabled },
    { "If-Match": etag ?? (await settings()).headers.get("etag") });
  const mailbox = [];
  async function accept(message) {
    assert.deepEqual(message.recipient, { issuer: env.OIDC_ISSUER, subject: env.OIDC_OWNER_SUBJECT });
    assert.ok(["weekly", "monthly"].includes(message.kind));
    mailbox.push(message);
    return "accepted";
  }
  const deliver = (kind, when = asOf, sink = accept) => deliverOwnerSummary(env, pool, kind, when, sink);
  const ledger = async () => (await pool.query("SELECT state FROM owner_mail_deliveries WHERE issuer=$1 AND subject=$2 ORDER BY start_date",
    [env.OIDC_ISSUER, env.OIDC_OWNER_SUBJECT])).rows;
  return { ...fixture, owner, settings, change, mailbox, deliver, accept, pool, ledger };
}

for (const weekly of [false, true]) for (const monthly of [false, true]) {
  test(`owner settings and one delivery per completed period (weekly=${weekly}, monthly=${monthly})`, async t => {
    const { owner, settings, change, mailbox, deliver, ledger } = await setup(t);
    assert.equal((await settings()).status, 401);
    await owner.login();
    const initial = await settings();
    assert.deepEqual(await initial.json(), { weekly: false, monthly: false });
    const tag = initial.headers.get("etag");
    assert.equal((await owner.request(path + "/weekly", "PUT", { enabled: true, recipient: "other" }, { "If-Match": tag })).status, 400);
    assert.equal((await owner.request(path + "/weekly", "PUT", { enabled: true }, { Origin: "https://example.test", "If-Match": tag })).status, 403);
    assert.equal((await change("weekly", weekly, tag)).status, 200);
    assert.equal((await change("monthly", monthly, tag)).status, 412);
    assert.equal((await change("monthly", monthly)).status, 200);
    const old = (await settings()).headers.get("etag");
    await owner.request("/auth/logout", "POST");
    assert.equal((await settings()).status, 401);
    await owner.login();
    assert.equal((await change("weekly", !weekly, old)).status, 412);
    assert.deepEqual(await (await settings()).json(), { weekly, monthly });
    assert.equal(await deliver("weekly"), weekly ? "unconnected" : "disabled");
    assert.equal((await owner.request("/v1/settings", "PUT", { organizationId: organization })).status, 200);
    const directory = await (await owner.request("/v1/projects")).json();
    assert.equal((await owner.request("/v1/projects", "PUT", { scope: directory.scope, version: 0, projectId, clientId, from: "2025-01-01" })).status, 204);
    const contracts = await owner.request("/v1/monthly-contracts?month=2025-12");
    assert.equal((await owner.request("/v1/monthly-contracts", "PUT", {
      clientId, month: "2025-12", minimumSeconds: 61, maximumSeconds: 120, version: 0,
    }, { "Contract-Edit-Scope": contracts.headers.get("Contract-Edit-Scope") })).status, 200);
    await Promise.all(["weekly", "monthly", "monthly", "weekly"].map(kind => deliver(kind)));
    await deliver("weekly");
    await deliver("monthly");
    assert.deepEqual(mailbox.map(m => m.kind).sort(), [...(monthly ? ["monthly"] : []), ...(weekly ? ["weekly"] : [])]);
    for (const message of mailbox) {
      assert.match(message.text, /登録済みの請求可能時間　1分/);
      assert.match(message.text, /未登録の候補時間　未接続/);
      if (message.kind === "monthly") assert.match(message.text, /Example client　実績 1分.*1秒不足/);
      else assert.doesNotMatch(message.text, /Example client/);
    }
    assert.deepEqual(await ledger(), mailbox.map(() => ({ state: "accepted" })));
  });
}

test("background delivery requires an unambiguous fixed owner before reading preferences", async t => {
  const { env, pool, accept, mailbox, ledger } = await setup(t);
  for (const policy of [
    { OIDC_ACCESS_MODE: "provider-assigned", OIDC_OWNER_SUBJECT: undefined },
    { OIDC_ACCESS_MODE: "provider-assigned" }, { OIDC_ACCESS_MODE: "unknown" },
  ]) {
    await assert.rejects(deliverOwnerSummary({ ...env, ...policy }, pool, "weekly", asOf, accept),
      /Invalid summary configuration/);
  }
  assert.deepEqual(mailbox, []);
  assert.deepEqual(await ledger(), []);
});

test("completed week and month read only the owner's device seconds inside each period", async t => {
  const { owner, pool, env, change, mailbox, deliver } = await setup(t);
  await owner.login();
  await owner.request("/v1/settings", "PUT", { organizationId: organization });
  const { scope } = await (await owner.request("/v1/projects")).json();
  for (const [deviceId, org, times] of [
    ["owner-device", organization, ["2025-11-30T15:00:00Z", "2025-12-21T15:00:00Z",
      "2025-12-24T11:00:00Z", "2025-12-28T15:00:00Z", "2025-12-31T15:00:00Z"]],
    ["other-device", otherOrganization, ["2025-12-23T15:00:00Z"]],
  ]) {
    const token = randomBytes(32).toString("base64url");
    await pool.query(`INSERT INTO sync_devices (device_id,credential_digest,display_number,owner_issuer,
      owner_subject,connection_id,organization_id,user_id,member_id) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
    [deviceId, createHash("sha256").update(token).digest(), env.OIDC_ISSUER, env.OIDC_OWNER_SUBJECT,
      scope.connectionId, org, scope.userId, scope.memberId]);
    const events = times.map((capturedAt, i) => ({ position: i + 1, eventId: "sample-" + i, capturedAt }));
    const synced = await owner.request("/v1/device-events", "POST", { protocolVersion: 1, deviceId, events },
      { Cookie: "", Authorization: "Bearer " + token });
    assert.equal(synced.status, 200);
    assert.equal((await synced.json()).receivedThrough, times.length);
  }
  for (const [kind, seconds] of [["weekly", 1], ["monthly", 3]]) {
    assert.equal((await change(kind, true)).status, 200);
    assert.equal(await deliver(kind), "accepted");
    const message = mailbox.at(-1);
    assert.match(message.text, /登録済みの請求可能時間　1分/);
    assert.ok(message.text.includes("未登録の候補時間　" + seconds + "秒"));
  }
});

test("definite rejection retries, unknown replies stay reserved, and disabling takes effect during a read", async t => {
  const { owner, change, mailbox, accept, deliver, pool, env, upstream, holdMembership, ledger } = await setup(t);
  await owner.login();
  await change("monthly", true);
  await owner.request("/v1/settings", "PUT", { organizationId: organization });
  assert.equal(await deliverOwnerSummary({ ...env, OIDC_OWNER_SUBJECT: "other-owner" }, pool, "monthly", asOf, accept), "disabled");
  const user = upstream.user;
  upstream.user = otherOrganization;
  await assert.rejects(deliver("monthly"));
  upstream.user = user;
  for (const foreign of [{ organization_id: otherOrganization }, { user_id: otherOrganization }]) {
    upstream.entries.push({ ...upstream.entries[0], id: "00000000-0000-4000-8000-000000000099", ...foreign });
    await assert.rejects(deliver("monthly"));
    upstream.entries.pop();
  }
  assert.equal(mailbox.length, 0);
  assert.deepEqual(await ledger(), []);
  assert.equal(await deliver("monthly", asOf, async () => "rejected"), "rejected");
  assert.equal(await deliver("monthly"), "accepted");

  const next = "2026-02-05T00:00:00Z";
  await assert.rejects(deliver("monthly", next, async msg => {
    await accept(msg);
    throw new Error("Synthetic lost reply");
  }));
  assert.equal(await deliver("monthly", next), "alreadyReserved");
  assert.equal(mailbox.length, 2);
  const later = "2026-03-01T00:00:00Z";
  const switching = holdMembership();
  const interrupted = deliver("monthly", later);
  await switching.reached;
  await owner.request("/v1/settings", "PUT", { organizationId: otherOrganization });
  switching.release();
  assert.equal(await interrupted, "connectionChanged");

  const revoking = holdMembership();
  const pending = deliver("monthly", later);
  await revoking.reached;
  assert.equal((await change("monthly", false)).status, 200);
  revoking.release();
  assert.equal(await pending, "disabled");
  assert.equal(mailbox.length, 2);
  assert.deepEqual(await ledger(), [{ state: "accepted" }, { state: "pending" }]);
});
