import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { createProjectHistoryStore } from "../projects/postgres.ts";
import { registrationStore } from "../registration/store.ts";
import { scopeKey } from "../sync/scope.ts";
import { databaseRelay } from "../test/database-relay.mjs";
import { at, clientA, day, generationFixture, hash, material, month, projectA, report } from "../test/generation-fixture.mjs";
import { disposableDatabase, earlierEnded } from "../test/databases.mjs";
import { createPool, transaction } from "./index.ts";

const moments = ["while idle", "in the transaction", "waiting for a lock", "before the commit arrives", "before the commit is answered"];
const line = /^database connection lost \((?:[A-Z0-9_]+|closed)\)$/;
const has = text => sql => sql.includes(text);
const commitOf = text => (sql, statements) => sql === "COMMIT" && statements.some(has(text));

/** A server whose connections to the database can be broken. What it logs is checked at the end. */
async function server(t, options = {}) {
  let relay;
  const lines = [];
  t.mock.method(console, "error", (...values) => lines.push(values.join(" ")));
  const f = await generationFixture(t, { timing: { tickMs: 20, retryMs: 20 }, ...options, database: async url => (relay = await databaseRelay(t, url)).href });
  const { scope } = await (await f.request("/v1/projects")).json();
  const ownerLock = scopeKey({ ...scope, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT });
  const count = async (sql, values) => (await f.pool.query(sql, values)).rowCount;
  /** Breaks one connection at that moment of the work that contains the statement. */
  async function interrupted(moment, statement, act) {
    if (moment === "while idle") {
      // The server knows of each broken connection once it has said so.
      const before = lines.length, broken = relay.cut();
      await f.until(() => lines.length - before, count => count >= broken);
      return act();
    }
    if (moment !== "waiting for a lock") {
      const broken = relay.breakAt(moment === "before the commit is answered" ? "after" : "before", moment === "in the transaction" ? has(statement) : commitOf(statement));
      const [result] = await Promise.all([act(), broken]);
      return result;
    }
    const gate = await f.pool.connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ownerLock]);
      const acting = act();
      const ended = await f.until(async () => (await f.pool.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rowCount, Boolean);
      assert.ok(ended > 0);
      await gate.query("COMMIT");
      return await acting;
    } finally { gate.release(); }
  }
  /** Whatever was open or held when the work was broken comes to an end. New work of the server may go on meanwhile. */
  async function free() {
    const { rows: tickets } = await f.pool.query("SELECT worker FROM report_jobs WHERE worker IS NOT NULL AND stage<>'write'");
    await earlierEnded(f.pool);
    await f.until(() => count("SELECT 1 FROM report_jobs WHERE worker=ANY($1)", [tickets.map(row => row.worker)]), held => held === 0);
  }
  return { f, relay, lines, count, interrupted, free };
}

test("device requests broken anywhere are refused, and done once when they are repeated", { timeout: 90_000 }, async t => {
  const { f, count, interrupted, free, lines } = await server(t);
  const pc = await f.device("机のPC");
  let position = 2;
  for (const moment of moments) await t.test("records, " + moment, async () => {
    const events = [{ eventId: "x" + position, position: ++position, start: at(day, "11:00"), end: at(day, "11:10"), workspace: "app-a" }];
    const send = async () => { const response = await pc.send("/v1/device-events", { ...pc.base, events }); return [response.status, response.ok && (await response.json()).receivedThrough]; };
    const first = await interrupted(moment, "INSERT INTO public.device_events", send);
    assert.deepEqual(first, moment === "while idle" ? [200, position] : [503, false]);
    assert.deepEqual(await send(), [200, position]);
    assert.equal(await count("SELECT 1 FROM device_events WHERE position=$1", [position]), 1);
    await free();
  });
  for (const moment of moments) await t.test("registration, " + moment, async () => {
    const before = await count("SELECT 1 FROM sync_devices");
    const { code } = await (await f.request("/v1/devices/pairings", "POST", {})).json();
    const value = { protocolVersion: 2, code, credentialSha256: hash(randomBytes(32).toString("base64url")), name: "新しいPC", platform: "windows" };
    const send = async () => (await pc.send("/v1/device-registrations", value)).status;
    assert.equal(await interrupted(moment, "INSERT INTO public.sync_devices", send), moment === "while idle" ? 201 : 503);
    assert.equal(await send(), ["while idle", "before the commit is answered"].includes(moment) ? 200 : 201);
    assert.equal(await count("SELECT 1 FROM sync_devices"), before + 1);
    await free();
  });
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "作業"));
  for (const moment of moments) await t.test("a returned text, " + moment, async () => {
    const id = await f.draft(clientA, day);
    const run = await f.until(() => pc.claim(), Boolean);
    const send = () => pc.result(run, { text: report("本文") });
    assert.equal(await interrupted(moment, "UPDATE public.report_runs SET state=$2", send), moment === "while idle" ? 204 : 503);
    assert.equal(await send(), 204);
    assert.equal((await f.settled(clientA, day, id)).original.body, "本文");
    assert.equal(await count("SELECT 1 FROM report_originals WHERE job_id=$1", [id]), 1);
    await free();
  });
  assert.ok(lines.length >= 15 && lines.every(text => line.test(text)), lines.find(text => !line.test(text)));
});

test("what the server does by itself goes on after a break, and is done once", { timeout: 90_000 }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const { f, count, interrupted, free, lines } = await server(t, { now, timing: { tickMs: 20, retryMs: 20 } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  const saved = "INSERT INTO public.report_originals";
  const original = async id => {
    await f.until(async () => (await f.pool.query("SELECT state FROM report_jobs WHERE id=$1", [id])).rows[0]?.state, state => state === "completed");
    assert.equal(await count("SELECT 1 FROM report_originals WHERE job_id=$1", [id]), 1);
    await free();
  };
  for (const moment of moments) await t.test("bullets, " + moment, async () => original(await interrupted(moment, saved, () => f.draft(clientA, `${month}-05`, "bullets"))));
  await pc.materials(material("r0", "以前の作業", { at: at(month + "-05", "10:00") }));
  for (const moment of moments) await t.test("saving a returned text, " + moment, async () => {
    const id = await f.draft(clientA, `${month}-05`);
    const run = await f.until(() => pc.claim(), Boolean);
    if (moment === "waiting for a lock") {
      // The answer to the device waits for the same lock, so let it through first.
      f.upstream.fail = true;
      assert.equal(await pc.result(run, { text: report("本文") }), 204);
      await f.until(async () => (await f.pool.query("SELECT 1 FROM report_outages")).rowCount, Boolean);
      await interrupted(moment, saved, async () => { f.upstream.fail = false; });
    } else assert.equal(await interrupted(moment, saved, () => pc.result(run, { text: report("本文") })), 204);
    await original(id);
  });
  await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01'");
  await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
  for (const [index, moment] of moments.entries()) await t.test("an automatic start, " + moment, async () => {
    const period = `${month}-${11 + index}`;
    const started = () => count("SELECT 1 FROM report_jobs WHERE started_at IS NOT NULL AND period=$1", [period]);
    await pc.materials(material("auto" + index, "作業", { at: at(period, "10:00") }));
    await interrupted(moment, "started_at=$", () => f.pool.query("UPDATE report_materials SET received_at=public.report_clock()-interval '11 minutes'"));
    await f.until(started, Boolean);
    await f.worked();
    assert.equal(await started(), 1);
    await free();
  });
  assert.ok(lines.length >= 15 && lines.every(text => line.test(text)), lines.find(text => !line.test(text)));
});

test("a job whose taking is not answered is free again at once", { timeout: 60_000 }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const { f, relay, free } = await server(t, { now, timing: { tickMs: 20, retryMs: 20 } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.claim();
  // The database has given the ticket, and nobody heard of it. Its two minutes do not pass in this test.
  const lost = (...parts) => relay.breakAt("after", sql => ["FOR UPDATE OF j SKIP LOCKED", ...parts].every(part => sql.includes(part)));
  const state = async id => (await f.pool.query("SELECT state FROM report_jobs WHERE id=$1", [id])).rows[0].state;
  await t.test("bullets", async () => {
    const [id] = await Promise.all([f.draft(clientA, month + "-05", "bullets"), lost("j.method='bullets'", "j.id)=")]);
    await f.pool.query("UPDATE report_jobs SET next_attempt_at=report_clock() WHERE id=$1", [id]);
    await f.until(() => state(id), value => value === "completed");
  });
  await pc.materials(material("r0", "以前の作業", { at: at(month + "-05", "10:00") }));
  await t.test("a job for a device, its end and its text", async () => {
    const id = await f.draft(clientA, month + "-05");
    const [refused] = await Promise.all([pc.send("/v1/device-generation/claim", { ...pc.base, providers: ["claude"] }), lost("j.stage='prepare'")]);
    assert.equal(refused.status, 503);
    const silent = await f.until(() => pc.claim(), Boolean);
    const lapsed = lost("j.stage='write' AND NOT");
    await f.pool.query("UPDATE report_jobs SET worker_until=report_clock() WHERE id=$1", [id]);
    await lapsed;
    const run = await f.until(() => pc.claim(), Boolean);
    assert.equal(await pc.heartbeat(silent), 409);
    const saved = lost("j.stage='save'");
    f.upstream.fail = true;
    assert.equal(await pc.result(run, { text: report("本文") }), 204);
    f.upstream.fail = false;
    await saved;
    await f.until(() => state(id), value => value === "completed");
  });
  await t.test("a period", async () => {
    await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01'");
    await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
    await pc.materials(material("auto", "作業", { at: at(month + "-15", "10:00") }));
    const taken = lost("j.state='planned'", "report_materials");
    await f.pool.query("UPDATE report_materials SET received_at=report_clock()-interval '11 minutes'");
    await taken;
    await f.until(async () => (await f.pool.query("SELECT 1 FROM report_jobs WHERE started_at IS NOT NULL")).rowCount, count => count === 1);
  });
  await free();
});

test("a reservation of time is made once, whatever becomes of the answer", { timeout: 60_000 }, async t => {
  const { pool: direct, url } = await disposableDatabase(t, ["projects/001_project_history.sql", "registration/001_candidate_registrations.sql", "registration/002_confirmation_evidence.sql"]);
  const relay = await databaseRelay(t, url);
  const pool = createPool({ connectionString: relay.href }, () => {});
  t.after(() => pool.end());
  const store = registrationStore(pool);
  const scope = { connectionId: "c", organizationId: "o", memberId: "m", userId: "u" }, project = { id: "p", version: 1, clientId: "a" };
  await direct.query("INSERT INTO project_history (connection_id,organization_id,member_id,user_id,project_id,version,changes) VALUES ('c','o','m','u','p',1,'{}')");
  const rows = async () => (await direct.query("SELECT state FROM candidate_registrations ORDER BY starts_at")).rows.map(row => row.state);
  const interval = hour => ({ start: `2025-12-01T${hour}:00:00Z`, end: `2025-12-01T${hour}:30:00Z` });
  const reserve = hour => store.reserve("k", scope, interval(hour), project, () => {}, async () => true);
  const confirm = hour => store.confirm("k", scope, interval(hour), project, "entry", () => {});
  const insert = "INSERT INTO public.candidate_registrations", update = "UPDATE public.candidate_registrations";
  await Promise.all([assert.rejects(reserve("01")), relay.breakAt("before", commitOf(insert))]);
  assert.deepEqual(await rows(), []);
  await Promise.all([assert.rejects(reserve("01")), relay.breakAt("after", commitOf(insert))]);
  assert.deepEqual(await rows(), ["pending"]);
  assert.equal(await reserve("01"), false);
  await Promise.all([assert.rejects(confirm("01")), relay.breakAt("after", commitOf(update))]);
  assert.deepEqual(await rows(), ["confirmed"]);
  assert.equal(await confirm("01"), false);
});

test("contracts and memberships saved over a broken connection are saved once", { timeout: 60_000 }, async t => {
  const { pool: direct, url } = await disposableDatabase(t, ["projects/001_project_history.sql", "contracts/001_monthly_contracts.sql"]);
  const relay = await databaseRelay(t, url);
  const pool = createPool({ connectionString: relay.href, max: 1 }, () => {});
  t.after(() => pool.end());
  const contracts = createMonthlyContractStore(pool), projects = createProjectHistoryStore(pool, { issuer: "i", subject: "s" });
  const scope = { connectionId: "c", organizationId: "o", memberId: "m", userId: "u" };
  const works = {
    contract: ["monthly_contracts", version => contracts.save(scope, { clientId: "a", month: "2025-12", minimumSeconds: version, maximumSeconds: null, version })],
    membership: ["project_history", version => projects.confirm(scope, { scope, projectId: "p", clientId: "a", from: `2025-12-0${version + 1}`, version })],
  };
  for (const [name, [table, save]] of Object.entries(works)) await t.test(name, async () => {
    const version = async () => Number((await direct.query(`SELECT version FROM ${table}`)).rows[0]?.version ?? 0);
    for (const match of [has(table), commitOf(table)]) {
      await Promise.all([assert.rejects(save(0)), relay.breakAt("before", (sql, statements) => match(sql.toLowerCase() === "commit" ? "COMMIT" : sql, statements))]);
      assert.equal(await version(), 0);
    }
    await Promise.all([assert.rejects(save(0)), relay.breakAt("after", (sql, statements) => sql.toLowerCase() === "commit" && statements.some(has(table)))]);
    assert.equal(await version(), 1);
    // The version tells that it had been saved. The only connection of the pool works again.
    await assert.rejects(save(0), { code: "versionConflict" });
    await save(1);
    assert.equal(await version(), 2);
  });
  await earlierEnded(direct);
});

test("while the database is away the process goes on, and everything comes back with it", { timeout: 120_000 }, async t => {
  const { f, relay, count, free } = await server(t);
  const stray = [];
  const note = error => stray.push(error);
  process.on("unhandledRejection", note);
  t.after(() => process.off("unhandledRejection", note));
  const pc = await f.device("机のPC");
  const id = await f.draft(clientA, day, "bullets");
  await pc.materials(material("r1", "作業", { at: at(month + "-05", "10:00") }));
  await f.assign("app-a", projectA);
  const device = await f.draft(clientA, month + "-05");
  const [, claimed] = await Promise.all([relay.breakAt("before", has("INSERT INTO public.report_runs")).then(() => relay.down()),
    pc.send("/v1/device-generation/claim", { ...pc.base, providers: ["claude"] })]);
  assert.equal(claimed.status, 503);
  const events = [{ eventId: "late", position: 3, start: at(day, "12:00"), end: at(day, "12:10"), workspace: "app-a" }];
  const send = async () => (await pc.send("/v1/device-events", { ...pc.base, events })).status;
  const until = Date.now() + Number(process.env.DATABASE_AWAY_MS ?? 1500);
  do {
    assert.equal(await send(), 503);
    assert.equal((await fetch(f.origin + "/api/health")).status, 200);
    assert.equal((await f.request("/v1/devices")).status, 503);
    await delay(200);
  } while (Date.now() < until);
  await relay.up();
  assert.equal(await send(), 200);
  await f.settled(clientA, day, id);
  assert.equal(await count("SELECT 1 FROM report_originals WHERE job_id=$1", [id]), 1);
  await f.until(() => pc.claim(), Boolean);
  assert.equal(await count("SELECT 1 FROM report_runs WHERE job_id=$1", [device]), 1);
  await free();
  assert.deepEqual(stray, []);
});

test("the wait for earlier transactions sees one that was left open, and no later one", { timeout: 30_000 }, async t => {
  const { pool } = await disposableDatabase(t, []);
  const left = await pool.connect(), later = await pool.connect();
  await left.query("BEGIN");
  let over = false;
  const waiting = earlierEnded(pool).then(() => { over = true; });
  // It has asked at least twice by then, once it has asked at all.
  const asked = async () => Number((await pool.query("SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%xact_start <%' AND pid<>pg_backend_pid()")).rows[0].count);
  while (!await asked()) await delay(5);
  await later.query("BEGIN");
  await delay(50);
  assert.equal(over, false);
  await left.query("ROLLBACK");
  await waiting;
  await later.query("ROLLBACK");
  left.release();
  later.release();
});

test("a broken connection is given up, and the first error is the one that is told", { timeout: 30_000 }, async t => {
  const { url } = await disposableDatabase(t, []);
  const lines = [];
  const pool = createPool({ connectionString: url.href, max: 1 }, text => lines.push(text));
  t.after(() => pool.end());
  const pid = async db => (await db.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  let first;
  await assert.rejects(transaction(pool, async db => { first = await pid(db); await db.query("SELECT pg_terminate_backend(pg_backend_pid())"); }), { code: "57P01" });
  assert.notEqual(await pid(pool), first);
  await assert.rejects(transaction(pool, async () => { throw new Error("架空の失敗"); }), /架空の失敗/);
  // An error that was caught on the way still undoes everything, so it may not pass for a success.
  await assert.rejects(transaction(pool, async db => { await db.query("SELECT 1/0").catch(() => {}); }), /rolled back/);
  // An idle one is told as well, here with the reason of PostgreSQL.
  const other = createPool({ connectionString: url.href }, () => {});
  await other.query("SELECT pg_terminate_backend($1)", [await pid(pool)]);
  await other.end();
  for (let n = 0; n < 100 && lines.length < 2; n++) await delay(20);
  assert.deepEqual(lines, ["database connection lost (closed)", "database connection lost (57P01)"]);
});
