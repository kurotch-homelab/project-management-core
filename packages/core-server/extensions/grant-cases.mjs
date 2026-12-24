import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "@project-management/core-server";
import { ownerFixture, organization, clientId } from "../test/owner-fixture.ts";
import { ownerHttp } from "../test/owner-http.mjs";
import { exampleExtensions, month } from "../test/extension-fixture.mjs";

const actual = ["actualSeconds"];
const both = ["actualSeconds", "maximumSeconds"];
export const dispatchCases = [
  { name: "job receives fields added at dispatch", surface: "job", before: actual, after: both },
  { name: "job omits fields removed at dispatch", surface: "job", before: both, after: actual },
  { name: "job denies a month removed at dispatch", surface: "job", before: actual, change: "remove month", status: 403 },
  { name: "job records failure when grants cannot be read", surface: "job", before: actual, change: "unavailable", status: 503 },
  { name: "job skips grants after sign-out while waiting for settings", surface: "job", before: actual, change: "logout", status: 401 },
  { name: "API uses the fields available after locking settings", surface: "api", before: both, after: actual },
  { name: "screen uses the fields available after locking settings", surface: "screen", before: actual, after: both },
  { name: "API skips grants after the connection changes while waiting", surface: "api", before: actual, change: "save", status: 409 },
];

async function emptyDatabase(t, surface) {
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const url = new URL("postgresql://summary_demo@localhost/summary_demo");
  url.searchParams.set("host", process.env.PGHOST);
  const admin = new Pool({ connectionString: url.href });
  const name = "grant_" + surface + "_" + crypto.randomUUID().replaceAll("-", "");
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } finally {
    await admin.end();
  }
  url.pathname = "/" + name;
  const pool = new Pool({ connectionString: url.href });
  t.after(() => pool.end());
  for (const migration of ["001_client_extensions.sql", "002_running_jobs.sql"]) {
    await pool.query(await readFile(new URL(migration, import.meta.url), "utf8"));
  }
  return { pool, url };
}

// Observe the actual wait on the setting row from another connection. No timer determines the grant change.
async function waitForSettingLock(blocker) {
  const deadline = Date.now() + 8000;
  do {
    const { rows } = await blocker.query(
      "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))");
    if (rows.length) return;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail("Extension did not wait for the client setting");
}

export async function checkDispatch(t, { surface, before, after = [], change, status = 200 }) {
  const { pool, url } = await emptyDatabase(t, surface);
  const { config, reads, calls } = exampleExtensions();
  let fields = before;
  let phase = "setup";
  const evaluations = [];
  const selected = config.installed[0];
  selected.grants = scope => {
    evaluations.push(phase);
    assert.equal(scope.organizationId, organization);
    if (phase === "dispatch" && change === "unavailable") throw new Error("Example grant source unavailable");
    if (phase === "dispatch" && change === "remove month") return [];
    return [{ clientId, month, fields }];
  };
  const otherEvaluations = [];
  config.installed[1].grants = () => { otherEvaluations.push(phase); return []; };
  const fixture = await ownerFixture(t, [organization]);
  const app = createApp({ ...fixture.env, CONTRACT_DATABASE_URL: url.href }, undefined, config);
  fixture.web.on("request", getRequestListener(request => app.fetch(request)));
  const { request, login } = ownerHttp(fixture.origin);
  await login();
  const save = () => request("/v1/settings", "PUT", { organizationId: organization });
  assert.equal((await save()).status, 200);
  const view = await request("/v1/extensions?clientId=" + clientId);
  assert.equal(view.status, 200);
  const headers = { "Extension-View-Scope": view.headers.get("Extension-View-Scope") };
  const path = "/v1/extensions/" + clientId + "/" + selected.extension.id;
  assert.equal((await request(path, "PUT", { version: 0, enabled: true }, headers)).status, 204);
  const setupEvaluations = [...evaluations, ...otherEvaluations];
  phase = "directory";
  const enabled = await request("/v1/extensions?clientId=" + clientId);
  assert.equal(enabled.status, 200);
  assert.deepEqual((await enabled.json()).extensions[0].screenMonths, [month]);
  const directoryEvaluations = evaluations.filter(value => value === "directory");
  phase = "reservation";
  const invoke = () => request(path + "/" + month + "/" + surface, "POST", undefined, headers);
  let id;
  if (surface === "job") {
    const queued = await invoke();
    assert.equal(queued.status, 200);
    id = (await queued.json()).id;
  }
  const start = () => request(path + "/jobs/" + id + "/start", "POST", undefined, headers);
  phase = "waiting";
  evaluations.length = 0;
  otherEvaluations.length = 0;
  const blocker = await pool.connect();
  let pending;
  try {
    await blocker.query("BEGIN");
    const row = await blocker.query("SELECT 1 FROM client_extensions WHERE client_id=$1 AND extension_id=$2 FOR UPDATE",
      [clientId, selected.extension.id]);
    assert.equal(row.rowCount, 1);
    pending = surface === "job" ? start() : invoke();
    await waitForSettingLock(blocker);
    if (id) {
      const history = await blocker.query("SELECT state FROM extension_history WHERE id=$1", [id]);
      assert.equal(history.rows[0].state, "running");
    }
    if (change === "logout") assert.equal((await request("/auth/logout", "POST")).status, 204);
    if (change === "save") assert.equal((await save()).status, 200);
    fields = after;
    phase = "dispatch";
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  const response = await pending;
  assert.equal(response.status, status);
  if (status === 200) {
    const expected = Object.fromEntries(after.map(field => [field, field === "actualSeconds" ? 60 : 600]));
    assert.deepEqual(calls.map(call => call.data), [expected], "handler must receive exactly the fields authorized at dispatch");
    assert.deepEqual(reads.map(read => read.fields), [after]);
    assert.deepEqual(calls.map(call => [call.surface, call.clientId, call.month]), [[surface, clientId, month]]);
  } else {
    assert.deepEqual([reads.length, calls.length], [0, 0]);
  }
  const expired = change === "logout" || change === "save";
  assert.deepEqual(evaluations, expired ? [] : ["dispatch"]);
  assert.deepEqual(otherEvaluations, []);
  assert.deepEqual(setupEvaluations, []);
  assert.deepEqual(directoryEvaluations, ["directory"]);
  phase = "history";
  if (change === "logout") await login();
  if (id) {
    const current = await request("/v1/extensions?clientId=" + clientId);
    assert.equal(current.status, 200);
    evaluations.length = 0;
    assert.equal((await request(path + "/jobs/" + id + "/start", "POST", undefined,
      { "Extension-View-Scope": current.headers.get("Extension-View-Scope") })).status, 409);
    assert.deepEqual(evaluations, []);
  }
  const history = await pool.query("SELECT state FROM extension_history");
  const expectedState = change === "unavailable" ? "failed" : status === 200 ? "completed" : "denied";
  // An obsolete direct request is rejected before an invocation is recorded.
  assert.deepEqual(history.rows, change === "save" ? [] : [{ state: expectedState }]);
}
