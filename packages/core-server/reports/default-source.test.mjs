import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createApp } from "@project-management/core-server";
import { extensionScopeKey, extensionView } from "@project-management/core-server/extensions/host";
import { getRequestListener } from "@hono/node-server";
import { clientId, organization, projectId, ownerFixture } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { day, extensionId, reportFixture, target } from "../test/report-fixture.mjs";

test("a report without its own reader uses completed billable solidtime descriptions", { timeout: 60_000 }, async t => {
  const { url, config, reports, inputs, clients, history } = await reportFixture(t);
  delete reports.read;
  const { env, origin, web, upstream } = await ownerFixture(t, [organization]);
  clients(upstream);
  const entry = (id, start, end, extra = {}) => ({ id: "00000000-0000-4000-8000-0000000009" + id, member_id: upstream.member,
    project_id: projectId, type: "work", billable: true, start, end, description: "作業 " + id, ...extra });
  upstream.entries = [
    entry("01", "2025-12-15T00:00:00Z", "2025-12-15T01:00:00Z", { user_id: crypto.randomUUID(), member_id: crypto.randomUUID() }),
    entry("02", "2025-12-15T01:00:00Z", "2025-12-15T02:00:00Z", { billable: false }),
    entry("03", "2025-12-15T02:00:00Z", null),
    entry("04", "2025-12-16T00:00:00Z", "2025-12-16T01:00:00Z"),
    entry("05", "2025-12-15T03:00:00Z", "2025-12-15T04:00:00Z", { description: "" }),
  ];
  upstream.organizationEntries = true;
  const app = createApp({ ...env, CONTRACT_DATABASE_URL: url.href, SOLIDTIME_ENTRY_SCOPE: "organization" }, undefined, config);
  web.on("request", getRequestListener(req => app.fetch(req)));
  const { login, request } = ownerHttp(origin);
  await login();
  assert.equal((await request("/v1/settings", "PUT", { organizationId: organization })).status, 200);
  const { scope } = await (await request("/v1/projects")).json();
  await history(scope);
  const headers = { "Extension-View-Scope": (await request("/v1/extensions?clientId=" + clientId)).headers.get("Extension-View-Scope") };
  // An extension rechecks a request by rebuilding its view from the settings ETag.
  const stamp = JSON.parse((await request("/v1/settings")).headers.get("ETag"));
  const actor = { ...scope, issuer: env.OIDC_ISSUER, subject: env.OIDC_OWNER_SUBJECT };
  assert.equal(extensionView(extensionScopeKey(actor), clientId, stamp), headers["Extension-View-Scope"]);
  assert.equal((await request("/v1/extensions/" + clientId + "/" + extensionId, "PUT", { enabled: true, version: 0 }, headers)).status, 204);
  const id = crypto.randomUUID();
  assert.equal((await request(target + "/" + day, "POST", { id, settingVersion: 1 }, headers)).status, 202);
  let job;
  for (let n = 0; n < 100 && job?.state !== "done"; n++) {
    [job] = (await (await request(target + "/" + day + "?id=" + id, "GET", undefined, headers)).json()).jobs;
    if (job?.state === "pending") await delay(20);
    else break;
  }
  // Only 01, 04 are complete, billable and described. 04 falls on another day and counts as excluded.
  assert.deepEqual(job.original, { version: 1, included: 1, excluded: 1, body: "作業 01" });
  assert.deepEqual(inputs.map(input => input.materials.map(row => row.text)), [["作業 01"]]);
  assert.ok(upstream.reads.some(path => path.endsWith("/time-entries")));
});
