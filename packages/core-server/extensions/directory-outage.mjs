import assert from "node:assert/strict";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { extensionDatabase } from "../test/extension-database.mjs";
import { exampleExtensions, month, secondClient } from "../test/extension-fixture.mjs";
import { clientId, organization, ownerFixture } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";

export async function checkDirectoryOutage(t) {
  const { url, pool } = await extensionDatabase(t);
  const fixture = await ownerFixture(t);
  fixture.upstream.clients.push({ id: secondClient, name: "Example B", is_archived: false });
  const { config, reads, calls } = exampleExtensions();
  const app = createApp({ ...fixture.env, CONTRACT_DATABASE_URL: url.href }, undefined, config);
  fixture.web.on("request", getRequestListener(request => app.fetch(request)));
  const { request, login } = ownerHttp(fixture.origin);
  await login();
  assert.equal((await request("/v1/settings", "PUT", { organizationId: organization })).status, 200);
  const base = "/v1/extensions";
  const directory = (client = clientId) => request(base + "?clientId=" + client);
  const headers = { "Extension-View-Scope": (await directory()).headers.get("Extension-View-Scope") };
  const [monthly, report] = config.installed;
  const path = item => base + "/" + clientId + "/" + item.extension.id;
  const save = (item, enabled, version) => request(path(item), "PUT", { enabled, version }, headers);
  const use = (item, surface) => request(path(item) + "/" + month + "/" + surface, "POST", undefined, headers);
  for (const item of config.installed) assert.equal((await save(item, true, 0)).status, 204);
  const reservation = await use(monthly, "job");
  assert.equal(reservation.status, 200);
  const { id } = await reservation.json();
  const start = () => request(path(monthly) + "/jobs/" + id + "/start", "POST", undefined, headers);
  const original = monthly.grants;
  monthly.grants = () => { throw new Error("synthetic grant failure detail"); };
  for (const response of [await start(), await use(monthly, "screen"), await use(monthly, "api"), await use(monthly, "job")]) {
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "");
  }
  assert.equal((await start()).status, 409);
  assert.deepEqual([reads, calls], [[], []]);

  const response = await directory();
  assert.equal(response.status, 200, "the owner can still read settings during one grant outage");
  assert.equal(response.headers.get("Extension-View-Scope"), headers["Extension-View-Scope"]);
  const data = await response.json();
  assert.doesNotMatch(JSON.stringify(data), /synthetic grant failure detail/);
  assert.deepEqual(data.clients.map(client => client.id).sort(), [clientId, secondClient].sort());
  assert.deepEqual(data.extensions, [
    { id: monthly.extension.id, name: monthly.name, enabled: true, version: 1, screenMonths: [], screenGrantsUnavailable: true },
    { id: report.extension.id, name: report.name, enabled: true, version: 1, screenMonths: [month] },
  ]);
  assert.equal(data.history.length, 4);
  assert.ok(data.history.every(entry => entry.extensionId === monthly.extension.id && entry.state === "failed"));
  const persisted = await pool.query("SELECT id,state FROM extension_history ORDER BY id");
  assert.deepEqual(persisted.rows, data.history.map(({ id, state }) => ({ id, state })).sort((a, b) => a.id.localeCompare(b.id)));
  const other = await (await directory(secondClient)).json();
  assert.deepEqual(other.history, []);
  assert.ok(other.extensions.every(entry => !entry.enabled && entry.version === 0 && !entry.screenGrantsUnavailable));
  assert.equal((await directory("unlisted")).status, 404);
  assert.equal((await use(report, "api")).status, 200);
  assert.deepEqual(reads.map(read => read.fields), [["actualSeconds"]]);
  assert.deepEqual(calls.map(call => call.data), [{ actualSeconds: 60 }]);
  assert.equal((await save(monthly, false, 0)).status, 409);
  assert.equal((await save(monthly, false, 1)).status, 204);
  assert.equal((await use(monthly, "api")).status, 403);
  const disabled = (await (await directory()).json()).extensions[0];
  assert.deepEqual(disabled, { id: monthly.extension.id, name: monthly.name, enabled: false, version: 2, screenMonths: [] });
  assert.equal((await save(monthly, true, 2)).status, 204);
  monthly.grants = original;
  const restored = await (await directory()).json();
  assert.deepEqual(restored.extensions[0], { ...disabled, enabled: true, version: 3, screenMonths: [month] });
  assert.ok(restored.history.some(entry => entry.id === id && entry.state === "failed"));
  assert.equal((await use(monthly, "screen")).status, 200);

  fixture.upstream.fail = true;
  assert.equal((await directory()).status, 503);
  fixture.upstream.fail = false;
  await pool.query("ALTER TABLE extension_history RENAME TO offline_example_history");
  assert.equal((await directory()).status, 503);
  assert.equal((await request("/auth/logout", "POST")).status, 204);
  assert.equal((await directory()).status, 401);
}
