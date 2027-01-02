import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { createPool } from "../database/index.ts";
import { createMonthlyContractStore, ContractStoreError } from "./index.ts";
import ids from "../../../spec/v1/examples/contracts/id-boundaries.json" with { type: "json" };
import update from "../../../spec/v1/examples/contracts/update.json" with { type: "json" };
import saved from "../../../spec/v1/examples/contracts/saved.json" with { type: "json" };
import rejections from "../../../spec/v1/examples/contracts/rejections.json" with { type: "json" };

const scope = { connectionId: "demo", organizationId: "example", memberId: "member-a" };
const first = { ...update, minimumSeconds: null, maximumSeconds: 0, version: 0 };
const migration = fileURLToPath(new URL("./001_monthly_contracts.sql", import.meta.url));

// Hold both writers at the table until their write statements are in flight in PostgreSQL.
async function race(pool, stores, requests) {
  const gate = await pool.connect();
  try {
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE public.monthly_contracts IN SHARE MODE");
    const results = Promise.allSettled(stores.map((store, i) => store.save(scope, requests[i])));
    const deadline = Date.now() + 10000;
    while (true) {
      const { rows } = await gate.query(
        "SELECT count(*)::integer AS waiting FROM pg_locks WHERE relation = 'public.monthly_contracts'::regclass AND mode = 'RowExclusiveLock' AND NOT granted",
      );
      if (rows[0].waiting === 2) break;
      assert.ok(Date.now() < deadline, "both writers must reach the write lock");
      await setTimeout(10);
    }
    await gate.query("COMMIT");
    const outcomes = await results;
    const winners = outcomes.filter(result => result.status === "fulfilled");
    const losers = outcomes.filter(result => result.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.ok(losers[0].reason instanceof ContractStoreError);
    assert.equal(losers[0].reason.code, "versionConflict");
    const expected = requests[outcomes.indexOf(winners[0])];
    assert.deepEqual(winners[0].value, { ...expected, version: expected.version + 1 });
    assert.deepEqual(await stores[0].read(scope, expected), winners[0].value);
    return winners[0].value;
  } finally {
    gate.release(true); // Disconnecting also releases the gate if an assertion failed.
  }
}

async function checkMaximumVersion(store, contract) {
  assert.deepEqual(await store.read(scope, contract), contract);
  const change = { ...contract, minimumSeconds: null, maximumSeconds: 1 };
  await assert.rejects(store.save(scope, change), { code: "invalidInput" });
  await assert.rejects(store.save(scope, { ...change, version: contract.version - 1 }), { code: "versionConflict" });
  assert.deepEqual(await store.read(scope, contract), contract);
}

test("monthly contracts in an isolated PostgreSQL cluster", async t => {
  const dir = mkdtempSync("/tmp/monthly-contracts-");
  const data = dir + "/data";
  const env = {
    PATH: process.env.PATH,
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    LANG: "C",
    PGHOST: dir,
    PGPORT: "5432",
    PGUSER: "fixture",
    PGPASSFILE: "/dev/null",
  };
  const run = (tool, ...args) => execFileSync(tool, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const config = database => ({ host: dir, port: 5432, user: "fixture", database, ssl: false });
  let started = false;
  const stores = [];
  const storeFor = database => {
    const store = createMonthlyContractStore(createPool(config(database)));
    stores.push(store);
    return store;
  };
  const admin = createPool(config("contracts"));
  try {
    run("initdb", "-D", data, "-U", "fixture", "-A", "trust", "--no-locale", "-E", "UTF8");
    appendFileSync(data + "/postgresql.conf", `\nlisten_addresses = ''\nunix_socket_directories = '${dir}'\n`);
    run("pg_ctl", "-w", "-D", data, "-l", dir + "/server.log", "start");
    started = true;
    run("createdb", "contracts");
    run("pg_dump", "-Fc", "-f", dir + "/before.dump", "contracts");
    run("psql", "-X", "-v", "ON_ERROR_STOP=1", "-1", "-d", "contracts", "-f", migration);
    const store = storeFor("contracts");
    const peers = [store, storeFor("contracts")];

    await t.test("blank limits, zero, invalid input and stale versions", async () => {
      assert.equal(await store.read(scope, first), null);
      await assert.rejects(store.save(scope, update), { code: "versionConflict" });
      assert.deepEqual(await store.save(scope, first), { ...first, version: 1 });
      assert.deepEqual(await store.read(scope, first), { ...first, version: 1 });
      assert.deepEqual(await store.save(scope, update), saved);
      for (const { request, code } of rejections) {
        await assert.rejects(store.save(scope, request), { code });
        assert.deepEqual(await store.read(scope, first), saved);
      }
      // The DB must protect the invariant for writers that bypass the adapter too.
      await assert.rejects(admin.query("UPDATE public.monthly_contracts SET maximum_seconds = 0"), { code: "23514" });
      assert.deepEqual(await store.read(scope, first), saved);
    });

    const variants = [
      [{ ...scope, connectionId: "demo-b" }, first],
      [{ ...scope, organizationId: "example-b" }, first],
      [{ ...scope, memberId: "member-b" }, first],
      [scope, { ...first, clientId: "b" }],
      [scope, { ...first, month: "2026-01" }],
    ];
    const rows = [];
    await t.test("each part of the key isolates reads and writes", async () => {
      for (const [i, [owner, key]] of variants.entries()) {
        const input = { ...key, minimumSeconds: i, maximumSeconds: Number.MAX_SAFE_INTEGER - i };
        assert.equal(await store.read(owner, key), null);
        assert.deepEqual(await store.save(owner, input), { ...input, version: 1 });
        const aligned = { ...input, version: saved.version };
        assert.deepEqual(await store.save(owner, { ...input, version: 1 }), aligned);
        rows.push([owner, aligned]);
      }
      for (const [owner, row] of rows) assert.deepEqual(await store.read(owner, row), row);
      assert.deepEqual(await store.read(scope, saved), saved);
    });

    await t.test("valid ID characters round-trip unchanged in all four key columns", async () => {
      for (const id of ids.accepted) {
        const owner = { connectionId: id, organizationId: id, memberId: id };
        const input = { ...first, clientId: id };
        const expected = { ...input, version: 1 };
        assert.deepEqual(await store.save(owner, input), expected);
        assert.deepEqual(await store.read(owner, input), expected);
        const stored = await admin.query(
          "SELECT connection_id, organization_id, member_id, client_id FROM public.monthly_contracts WHERE client_id = $1",
          [id],
        );
        assert.deepEqual(stored.rows, [{ connection_id: id, organization_id: id, member_id: id, client_id: id }]);
      }
    });

    const final = { ...first, clientId: "last-version", minimumSeconds: 0, maximumSeconds: 0, version: Number.MAX_SAFE_INTEGER };
    await t.test("the last representable update succeeds exactly once", async () => {
      await store.save(scope, { ...first, clientId: final.clientId });
      const previous = final.version - 1;
      const seed = await admin.query("UPDATE public.monthly_contracts SET version = $1 WHERE client_id = $2", [previous, final.clientId]);
      assert.equal(seed.rowCount, 1);
      assert.deepEqual(await store.save(scope, { ...final, version: previous }), final);
      await checkMaximumVersion(store, final);
    });

    const racing = { ...first, clientId: "race" };
    let winner;
    await t.test("two concurrent creates and two updates from the winning version", async () => {
      const created = await race(admin, peers, [racing, { ...racing, maximumSeconds: null }]);
      winner = await race(admin, peers, [
        { ...created, minimumSeconds: 0, maximumSeconds: null },
        { ...created, minimumSeconds: null, maximumSeconds: 10 },
      ]);
    });

    await t.test("restore schema and contract versions into fresh databases", async () => {
      run("pg_dump", "-Fc", "-f", dir + "/updated.dump", "contracts");
      await store.save(scope, { ...saved, minimumSeconds: null, maximumSeconds: null });
      // All five neighbors had the same version as the changed row at backup time.
      for (const [owner, row] of rows) assert.deepEqual(await store.read(owner, row), row);
      run("createdb", "recovered");
      run("pg_restore", "--single-transaction", "-d", "recovered", dir + "/updated.dump");
      const recovered = storeFor("recovered");
      await checkMaximumVersion(recovered, final);
      for (const [owner, row] of [[scope, saved], [scope, winner], ...rows]) {
        assert.deepEqual(await recovered.read(owner, row), row);
      }
      await assert.rejects(recovered.save(scope, update), { code: "versionConflict" });
      assert.deepEqual(await recovered.save(scope, saved), { ...saved, version: 3 });
      assert.deepEqual(await store.read(scope, first), { ...saved, minimumSeconds: null, maximumSeconds: null, version: 3 });
      run("createdb", "before_migration");
      run("pg_restore", "--single-transaction", "-d", "before_migration", dir + "/before.dump");
      assert.equal(run("psql", "-XAt", "-d", "before_migration", "-c",
        "SELECT to_regclass('public.monthly_contracts') IS NULL").toString().trim(), "t");
    });
  } finally {
    await Promise.all([admin.end(), ...stores.map(store => store.close())]);
    if (started) run("pg_ctl", "-w", "-D", data, "-m", "immediate", "stop");
    rmSync(dir, { recursive: true, force: true });
  }
});
