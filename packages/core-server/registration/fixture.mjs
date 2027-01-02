import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { mockReceiver } from "./mock-receiver.mjs";
import { createApp } from "@project-management/core-server";
import { disposableDatabase } from "../test/databases.mjs";
import { clientId, organization, otherOrganization, ownerFixture, projectId } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";

export async function registrationFixture(t) {
  const { pool, url } = await disposableDatabase(t, ["contracts/001_monthly_contracts.sql", "projects/001_project_history.sql",
    "sync/001_device_events.sql", "sync/002_candidate_scope.sql", "sync/003_device_pairing.sql", "registration/001_candidate_registrations.sql",
    "registration/002_confirmation_evidence.sql", "mcp/001_permissions.sql"]);
  const { env, origin, issuer, web, upstream, certFile } = await ownerFixture(t, [organization, otherOrganization]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
  const companyB = "00000000-0000-4000-8000-000000000008";
  upstream.clients.push({ id: companyB, name: "架空B社", is_archived: false });
  upstream.clients[0].name = "架空A社";
  upstream.entries = [];
  const calls = [];
  const fixture = { mode: "success" };
  const receiver = createServer(async (req, res) => {
    assert.equal(req.method, "POST");
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push(body);
    const entryId = randomUUID();
    if (fixture.mode === "lost") { res.destroy(); return; }
    if (fixture.mode === "refused") { res.statusCode = 422; res.end("{}"); return; }
    upstream.entries.push({ id: entryId, project_id: body.projectId, type: fixture.mode === "break" ? "break" : "work",
      billable: fixture.mode !== "nonbillable", start: body.start, end: body.end });
    if (fixture.afterReceive) await fixture.afterReceive();
    if (fixture.mode === "unavailable") upstream.fail = true;
    if (fixture.mode === "lostAfterSave") { res.destroy(); return; }
    res.end(JSON.stringify({ entryId }));
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => new Promise(resolve => { receiver.close(resolve); receiver.closeAllConnections(); }));
  const mock = mockReceiver(receiver.address().port);
  let app;
  function restart(enabled, entryScope) {
    upstream.organizationEntries = entryScope === "organization";
    app = createApp({ ...env, CONTRACT_DATABASE_URL: url.href, SOLIDTIME_ENTRY_SCOPE: entryScope }, undefined, undefined, enabled ? mock : undefined);
  }
  restart(false);
  const localHandler = getRequestListener(req => app.fetch(req));
  web.on("request", localHandler);
  function processFixture() {
    web.off("request", localHandler);
    return { web, certFile, env: { ...env, FIXTURE_RECEIVER_PORT: String(receiver.address().port) } };
  }
  const { login, request } = ownerHttp(origin);
  const get = async path => {
    const res = await request(path);
    assert.equal(res.status, 200);
    return res.json();
  };
  await login();
  const select = async organizationId => assert.equal((await request("/v1/settings", "PUT", { organizationId })).status, 200);
  await select(organization);
  const { scope } = await get("/v1/projects");
  const assign = async (company, version) => assert.equal((await request("/v1/projects", "PUT", {
    scope, projectId, from: "2025-12-01", clientId: company, version,
  })).status, 204);
  await assign(clientId, 0);
  const capturedAt = n => "2025-12-24T09:00:" + String(n).padStart(2, "0") + "Z";
  const events = [1,2,5,9,15,20,25,30].map((n,i) => ({ position: i + 1, eventId: "sample-" + i, capturedAt: capturedAt(n) }));
  for (const number of [1,2]) {
    const token = randomBytes(32).toString("base64url");
    const deviceId = "observation-source-" + number;
    await pool.query(`INSERT INTO sync_devices (device_id, credential_digest, owner_issuer, owner_subject,
      connection_id, organization_id, user_id, member_id, display_number) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [deviceId, createHash("sha256").update(token).digest(), issuer, env.OIDC_OWNER_SUBJECT, scope.connectionId,
        organization, scope.userId, scope.memberId, number]);
    const res = await request("/v1/device-events", "POST", { protocolVersion: 1, deviceId, events }, { Authorization: "Bearer " + token });
    assert.equal(res.status, 200);
  }
  const root = "/v1/registration";
  const target = (n = 1) => ({ period: "today", start: capturedAt(n), end: capturedAt(n === 1 ? 3 : n+1) });
  async function review(n) {
    const query = target(n);
    const { options } = await get(root + "/review?" + new URLSearchParams(query));
    return { ...query, confirmation: options[0].confirmation };
  }
  const post = (input, headers) => request(root + "/confirm", "POST", input, headers);
  const rows = async () => (await pool.query("SELECT project_id,client_id,state FROM candidate_registrations ORDER BY starts_at")).rows;
  const summary = () => get("/v1/time-summary?include=candidates");
  return { fixture, calls, origin, issuer, upstream, login, request, get, select, assign, restart, scope, pool, rows, summary,
    root, target, review, post, companyB, processFixture, database: url.href };
}
