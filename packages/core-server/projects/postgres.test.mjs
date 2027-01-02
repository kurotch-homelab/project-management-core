import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import test from "node:test";
import { createPool } from "../database/index.ts";
import { createProjectHistoryStore } from "./postgres.ts";
import { createProjectDemo, createProjectRoutes, timeline } from "./index.ts";
import change from "../../../spec/v1/examples/projects/change.json" with { type: "json" };

test("confirmed project dates survive reconnect and isolate concurrent writers and scopes", async () => {
  const dir = mkdtempSync("/tmp/project-history-");
  const env = { PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH, LANG: "C",
    PGHOST: dir, PGPORT: "5432", PGUSER: "fixture", PGPASSFILE: "/dev/null" };
  const run = (tool, ...args) => execFileSync(tool, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const config = { host: dir, port: 5432, database: "projects", user: "fixture", ssl: false };
  const stores = new Set();
  function connect() {
    const store = createProjectHistoryStore(createPool(config));
    stores.add(store);
    return store;
  }
  let started = false;
  try {
    run("initdb", "-D", dir + "/data", "-U", "fixture", "-A", "trust", "--no-locale", "-E", "UTF8");
    appendFileSync(dir + "/data/postgresql.conf", `\nlisten_addresses = ''\nunix_socket_directories = '${dir}'\n`);
    run("pg_ctl", "-w", "-D", dir + "/data", "-l", dir + "/server.log", "start");
    started = true;
    run("createdb", "projects");
    const admin = createPool(config);
    try {
      await admin.query(readFileSync(new URL("./001_project_history.sql", import.meta.url), "utf8"));
    } finally { await admin.end(); }

    const { scope } = change;
    const first = { ...change, from: "2025-12-01", clientId: "a", version: 0 };
    const writer = connect();
    await writer.confirm(scope, first);
    await writer.close();
    stores.delete(writer);
    const reader = connect();
    const peer = connect();
    assert.deepEqual(await reader.list(scope), [{ projectId: first.projectId, version: 1, changes: { [first.from]: "a" } }]);
    const outcomes = await Promise.allSettled([reader.confirm(scope, change), peer.confirm(scope, change)]);
    assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(outcomes.find(result => result.status === "rejected").reason.code, "versionConflict");
    for (const key of Object.keys(scope)) {
      const other = { ...scope, [key]: "other" };
      assert.deepEqual(await reader.list(other), []);
      await assert.rejects(reader.confirm(other, first), { code: "versionConflict" });
      await reader.confirm(other, { ...first, scope: other, clientId: "c" });
    }
    const catalogSession = createProjectDemo();
    const routes = store => createProjectRoutes(async () => ({ ...catalogSession, store }));
    const response = await routes(reader).request("/", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...change, from: "2025-12-21", clientId: null, version: 2 }),
    });
    assert.equal(response.status, 204);
    const directory = await (await routes(peer).request("/")).json();
    const [saved] = await reader.list(scope);
    assert.deepEqual(directory.projects[0].periods, timeline(saved.changes));
    assert.equal(saved.version, 3);
    assert.deepEqual(timeline(saved.changes), [
      { from: first.from, untilExclusive: change.from, clientId: "a" },
      { from: change.from, untilExclusive: "2025-12-21", clientId: "b" },
      { from: "2025-12-21", untilExclusive: null, clientId: null },
    ]);
  } finally {
    await Promise.all([...stores].map(store => store.close()));
    if (started) run("pg_ctl", "-w", "-D", dir + "/data", "-m", "immediate", "stop");
    rmSync(dir, { recursive: true, force: true });
  }
});
