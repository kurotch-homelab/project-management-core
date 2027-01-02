import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPool, transaction } from "../database/index.ts";
import { disposableDatabase, hang } from "../test/databases.mjs";
import { connect, connected, end, expire, Lost, plan, renew, request, seize, settle, takeNext } from "./queue.ts";

/*
 * The rules of the queue as a small model, and two servers that run the real statements in random orders. The clock of the
 * database stands still between the steps, so every row is known exactly. Two steps at once must come out as one of the
 * two orders would. QUEUE_TRIALS sets the number of orders.
 */
const trials = Number(process.env.QUEUE_TRIALS ?? 3000), workers = 6;
const minute = 60_000, hour = 60 * minute, dayMs = 24 * hour;
const base = Date.parse("2026-01-10T00:00:00Z");
const retry = 30_000;
const migrations = ["extensions/001_client_extensions.sql", "extensions/002_running_jobs.sql", "projects/001_project_history.sql", "sync/001_device_events.sql",
  "sync/002_candidate_scope.sql", "sync/003_device_pairing.sql", "reports/001_report_drafts.sql", "reports/002_report_revisions.sql", "reports/003_report_generation.sql", "reports/004_report_finishing.sql"];

async function database(t) {
  const { pool, url } = await disposableDatabase(t, migrations);
  await pool.query(`CREATE TABLE test_clock (at timestamptz NOT NULL);
    CREATE OR REPLACE FUNCTION public.report_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT at FROM public.test_clock';
    INSERT INTO client_extensions (scope,client_id,extension_id,enabled,version) VALUES ('s','a','x',true,1),('s','b','x',true,1)`.replace("INSERT INTO client", "INSERT INTO test_clock VALUES ('2026-01-10T00:00:00Z'); INSERT INTO client"));
  const servers = [0, 1].map(() => createPool({ connectionString: url.href, max: 3 }, () => {}));
  t.after(() => Promise.all(servers.map(server => server.end())));
  return { pool, servers };
}

function random(seed) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

const kinds = {
  bullets: ["j.state='pending' AND j.method='bullets'", job => job.state === "pending" && job.method === "bullets"],
  device: ["j.state='pending' AND j.method='ai' AND j.stage='prepare'", job => job.state === "pending" && job.method === "ai" && job.stage === "prepare"],
  save: ["j.state='pending' AND j.stage='save'", job => job.state === "pending" && job.stage === "save"],
  planned: ["j.state='planned'", job => job.state === "planned"],
};
const active = job => job.state === "planned" || job.state === "pending";
const held = (job, now) => job.worker !== null && job.until > now;

/** Plain arrays and no SQL. It shares nothing with the implementation but the names. */
class Model {
  constructor() { this.now = base; this.jobs = []; this.away = null; this.setting = 1; }
  clone() { return Object.assign(new Model(), structuredClone({ ...this })); }
  markOf(job, version) { return job.state === "planned" ? `${version}#${this.setting}` : version; }
  order() { return [...this.jobs].sort((a, b) => a.due - b.due || a.created - b.created || b.period.length - a.period.length || (a.period < b.period ? -1 : a.period > b.period ? 1 : 0) || (a.id < b.id ? -1 : 1)); }
  ready(job, version) { return active(job) && !held(job, this.now) && job.due <= this.now && !job.halted.includes(this.markOf(job, version)) && !(this.away && this.away.due > this.now); }
  take(kind, version, worker) {
    const job = this.order().find(job => this.ready(job, version) && kinds[kind][1](job));
    if (!job) return undefined;
    job.worker = worker;
    job.until = this.now + 2 * minute;
    return { id: job.id, mark: this.markOf(job, version) };
  }
  valid(ticket) { const job = this.jobs.find(job => job.id === ticket.id); return job && active(job) && job.worker === ticket.worker && job.until > this.now ? job : null; }
  settle(ticket, next) {
    const job = this.valid(ticket);
    if (!job) return false;
    const free = () => Object.assign(job, { worker: null, until: null }), fresh = () => Object.assign(job, { attempts: 0, faults: {}, reason: null });
    free();
    if (["completed", "failed", "denied", "skipped"].includes(next.to)) { if (next.to === "completed") fresh(); else if (next.reason !== undefined) job.reason = next.reason; job.state = next.to; }
    if (next.to === "write") { fresh(); Object.assign(job, { stage: "write", worker: next.run, until: this.now + 3 * minute }); }
    if (next.to === "save") { fresh(); Object.assign(job, { stage: "save", due: this.now, since: this.now }); }
    if (next.to === "again") Object.assign(job, { stage: "prepare", reason: next.reason, due: this.now });
    if (next.to === "wait") Object.assign(job, { reason: null, due: this.now + next.ms });
    if (next.to === "start") { fresh(); Object.assign(job, { state: "pending", halted: [], due: this.now, started: this.now, since: this.now }); }
    if (next.to === "fault") {
      for (const cause of next.passed) if (cause !== next.cause) delete job.faults[cause];
      const count = (job.faults[next.cause] ?? 0) + 1;
      const ends = next.lasting || (next.cause.startsWith("extension") && count >= 6);
      job.faults[next.cause] = ends ? 0 : count;
      if (ends) job.halted.push(ticket.mark);
      job.due = this.now + Math.min(hour, retry * 2 ** job.attempts);
      job.attempts++;
      job.reason = next.reason;
    }
    return true;
  }
  expire() {
    for (const job of this.jobs) {
      if (job.state === "pending" && job.stage !== "write" && (job.method === "ai" || job.attempts > 0) && !held(job, this.now) && job.since <= this.now - 7 * dayMs) Object.assign(job, { state: "failed", reason: "expired", worker: null, until: null });
    }
  }
  cancel(id) { const job = this.jobs.find(job => job.id === id); if (!active(job)) return false; Object.assign(job, { state: "failed", reason: "cancelled", worker: null, until: null }); return true; }
  rows() { return [...this.jobs].sort((a, b) => a.id < b.id ? -1 : 1).map(({ id, state, stage, worker, until, due, attempts, faults, halted, reason, started }) =>
    ({ id, state, stage, worker, until, due, attempts, faults: Object.fromEntries(Object.entries(faults).sort()), halted, reason, started })); }
}

const rowsOf = async pool => (await pool.query(`SELECT id,state,stage,worker,worker_until AS until,next_attempt_at AS due,attempts,faults,halted,reason,started_at AS started FROM report_jobs ORDER BY id::text COLLATE "C"`)).rows
  .map(row => ({ ...row, until: row.until?.getTime() ?? null, due: row.due.getTime(), started: row.started?.getTime() ?? null, faults: Object.fromEntries(Object.entries(row.faults).sort()) }));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

test(`two servers keep to the model of the queue in ${trials} random orders`, { timeout: hang }, async t => {
  const seen = { taken: 0, lost: 0, halted: 0, expired: 0, both: 0, steps: 0 };
  let following = 0;
  async function worker() {
    const { pool, servers } = await database(t);
    for (let trial = following++; trial < trials; trial = following++) {
      const next = random(0x51ab0 + trial), pick = values => values[Math.floor(next() * values.length)], log = [];
      await pool.query("DELETE FROM report_jobs"); await pool.query("DELETE FROM report_outages");
      await pool.query("UPDATE test_clock SET at=$1", [new Date(base)]);
      await pool.query("UPDATE client_extensions SET version=1");
      let model = new Model();
      const versions = ["1", "1"], tickets = [], finished = new Map();
      const marks = server => new Map([["x", versions[server]]]);

      /** One step: what it does to the model, and what the server does. Both give the same answer. */
      const steps = {
        take(server) {
          const kind = pick(Object.keys(kinds)), version = versions[server], memory = { worker: null };
          return { name: `take ${kind} on ${server}`, real: async () => { const ticket = await takeNext(servers[server], marks(server), kinds[kind][0], []); if (ticket) { memory.worker = ticket.worker; tickets.push(ticket); } return ticket ? { id: ticket.id, mark: ticket.mark } : null; },
            model: m => m.take(kind, version, memory.worker) ?? null };
        },
        settle(server) {
          if (!tickets.length) return null;
          // Often an old ticket: a server that was stopped, or comes too late.
          const ticket = next() < 0.6 ? tickets.at(-1) : pick(tickets);
          const cause = pick(["source", "extensionRead", "extension", "server"]);
          const to = ticket.state === "planned" ? pick([{ to: "start", version: 1, at: new Date(model.now).toISOString() }, { to: "wait", ms: 300_000 }, { to: "skipped", reason: null }, { to: "return" }, null, null, null])
            : pick([{ to: "completed" }, { to: "failed", reason: "noMaterials" }, { to: "denied", reason: null }, { to: "again", reason: "changed" }, { to: "return" }, { to: "save" },
              { to: "write", run: randomUUID(), summary: {}, versions: [] }, null, null, null, null, null]);
          const change = to ?? { to: "fault", cause, reason: cause + " failed", lasting: cause.startsWith("extension") && next() < 0.4, passed: ["source", "extensionRead", "extension", "server"].filter(() => next() < 0.3), firstMs: retry };
          return { name: `settle ${ticket.id.slice(0, 4)} ${JSON.stringify(change)} on ${server}`, real: async () => {
            try { await settle(servers[server], ticket, change); } catch (error) { assert.ok(error instanceof Lost, error); return false; }
            // The device holds it from now on.
            if (change.to === "write") tickets.push({ ...ticket, worker: change.run, state: "pending" });
            return true;
          }, model: m => m.settle(ticket, change) };
        },
        renew(server) {
          if (!tickets.length) return null;
          const ticket = pick(tickets);
          return { name: "renew", real: () => renew(servers[server], ticket), model: m => { const job = m.valid(ticket); if (job) job.until = m.now + 2 * minute; return !!job; } };
        },
        cancel(server) {
          if (!model.jobs.length) return null;
          const { id } = pick(model.jobs);
          return { name: "cancel " + id.slice(0, 4), real: () => transaction(servers[server], async db => { const [ticket] = await seize(db, "j.id=$1", [id]); if (ticket) await end(db, ticket, { to: "failed", reason: "cancelled" }); return !!ticket; }), model: m => m.cancel(id) };
        },
        expire: server => ({ name: "expire", real: async () => { await expire(servers[server], marks(server)); return true; }, model: m => { m.expire(); return true; } }),
      };
      async function check(name) {
        const rows = await rowsOf(pool);
        assert.ok(same(rows, model.rows()), `trial ${trial}, after ${name}\n${log.join("\n")}\n${JSON.stringify(rows, null, 1)}\n${JSON.stringify(model.rows(), null, 1)}`);
        // What has ended never changes. What is halted for a version is not tried with it again.
        for (const row of rows) {
          assert.equal(new Set(row.halted).size, row.halted.length);
          if (finished.has(row.id)) assert.equal(JSON.stringify(row), finished.get(row.id));
          else if (!active(row)) finished.set(row.id, JSON.stringify(row));
        }
      }
      for (let step = 0; step < 24; step++) {
        seen.steps++;
        const roll = next();
        if (!model.jobs.length || (roll < 0.14 && model.jobs.length < 6)) {
          const method = pick(["bullets", "ai"]), id = randomUUID(), period = pick(["2026-01-05", "2026-01-06", "2026-01"]), client = pick(["a", "b"]);
          const created = { id, period, state: "pending", stage: "prepare", method, worker: null, until: null, attempts: 0, faults: {}, halted: [], reason: null, started: null, created: model.now, since: model.now, due: model.now + (method === "bullets" ? 2 * minute : 0) };
          if (next() < 0.4) {
            await plan(pool, "SELECT 's' AS scope,$1::text AS client_id,'x' AS extension_id,$2::text AS period,1 AS version,public.report_clock() AS now", [client, period]);
            // Whatever became of the earlier one, a period is planned once.
            const { rows } = await pool.query("SELECT id FROM report_jobs WHERE planned_at IS NOT NULL AND client_id=$1 AND period=$2", [client, period]);
            assert.equal(rows.length, 1);
            if (!model.jobs.some(job => job.id === rows[0].id)) model.jobs.push({ ...created, id: rows[0].id, method: "ai", state: "planned", due: model.now });
          } else {
            await transaction(servers[0], db => request(db, { scope: "s", clientId: client, extensionId: "x", period }, id, 1, method));
            model.jobs.push(created);
          }
          log.push("new job");
        } else if (roll < 0.34) {
          model.now += pick([10_000, minute, 2 * minute, 3 * minute, 20 * minute, hour, hour, 8 * dayMs]);
          await pool.query("UPDATE test_clock SET at=$1", [new Date(model.now)]);
          log.push("now " + new Date(model.now).toISOString());
        } else if (roll < 0.38) {
          versions[pick([0, 1])] = pick(["1", "2", "3"]);
          log.push("versions " + versions);
        } else if (roll < 0.41) {
          model.setting++;
          await pool.query("UPDATE client_extensions SET version=$1", [model.setting]);
          log.push("setting " + model.setting);
        } else if (roll < 0.47) {
          // The connection fails or works again, as one server finds out for both.
          const works = next() < 0.5, known = model.away;
          let asked = 0;
          const answer = await connect(pick(servers), new Map(), "s", async () => { asked++; if (!works) throw new Error("架空の障害"); return "s"; }, value => value, retry).then(() => "ok", () => "away");
          const open = !known || known.due <= model.now;
          assert.deepEqual([asked, answer], [open ? 1 : 0, open && works ? "ok" : "away"]);
          if (open) model.away = works ? null : { attempts: (known?.attempts ?? 0) + 1, due: model.now + Math.min(hour, retry * 2 ** (known?.attempts ?? 0)) };
          const { rows: [row] } = await pool.query("SELECT attempts,next_attempt_at AS due FROM report_outages");
          assert.deepEqual(row && { attempts: row.attempts, due: row.due.getTime() }, model.away ?? undefined);
          log.push("connection " + answer);
        } else {
          const make = server => { for (;;) { const step = steps[next() < 0.45 ? "take" : pick(["settle", "settle", "settle", "settle", "settle", "renew", "cancel", "expire", "expire"])](server); if (step) return step; } };
          const first = make(0);
          if (next() < 0.35) {
            let second = make(1);
            const before = model;
            // It expires one after the other, so only with one of them it is a single step.
            const old = before.jobs.filter(job => job.since <= before.now - 7 * dayMs && job.state === "pending").length;
            if (old > 1 && [first, second].some(step => step.name === "expire")) second = { name: "nothing", real: async () => 1, model: () => 1 };
            log.push(`${first.name} | ${second.name}`);
            const answers = await Promise.all([first.real(), second.real()]);
            const rows = await rowsOf(pool);
            const fits = [[first, second, 0, 1], [second, first, 1, 0]].map(([a, b, i, j]) => {
              const copy = before.clone(), one = a.model(copy), two = b.model(copy);
              return same([one, two], [answers[i], answers[j]]) && same(rows, copy.rows()) ? copy : null;
            }).find(Boolean);
            assert.ok(fits, `trial ${trial}: neither order explains the result\n${log.join("\n")}\n${JSON.stringify(answers)}\n${JSON.stringify(rows, null, 1)}\n${JSON.stringify(before.rows(), null, 1)}`);
            model = fits;
            seen.both++;
          } else {
            log.push(first.name);
            const answer = await first.real();
            assert.ok(same(answer, first.model(model)), `trial ${trial}: ${JSON.stringify(answer)}\n${log.join("\n")}`);
            if (first.name.startsWith("take") && answer) seen.taken++;
            if (first.name.startsWith("settle") && !answer) seen.lost++;
          }
        }
        await check(log.at(-1));
      }
      seen.halted += model.jobs.filter(job => job.halted.length).length;
      seen.expired += model.jobs.filter(job => job.reason === "expired").length;
      // Everything works again. Each job that no installed version has failed gets its turn and ends, though the others stay.
      await pool.query("DELETE FROM report_outages");
      model.away = null;
      for (let round = 0; round < 4; round++) {
        model.now += 2 * hour;
        await pool.query("UPDATE test_clock SET at=$1", [new Date(model.now)]);
        for (let ticket; (ticket = await takeNext(pick(servers), marks(0), "j.stage<>'write'", []));) await settle(pool, ticket, { to: "completed" });
      }
      for (const row of await rowsOf(pool)) {
        const job = model.jobs.find(job => job.id === row.id);
        if (active(row) && row.stage !== "write") assert.ok(job.halted.includes(model.markOf(job, versions[0])), `trial ${trial}: a job never got its turn\n${log.join("\n")}`);
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));
  t.diagnostic(JSON.stringify(seen));
  if (trials >= 1000) for (const [name, count] of Object.entries(seen)) assert.ok(count > trials / 100, `${name}: ${count}`);
});

test("one server finds out whether the connection is back, however many ask", { timeout: hang }, async t => {
  const { pool, servers } = await database(t);
  let calls = 0;
  const ask = (works, n) => connect(servers[n % 2], new Map(), "s", async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); if (!works) throw new Error("架空の障害"); return "s"; }, value => value, retry).then(() => true, () => false);
  assert.equal(await ask(false, 0), false);
  for (const works of [false, true]) {
    calls = 0;
    assert.deepEqual(await Promise.all([0, 1, 2, 3].map(n => ask(true, n))), [false, false, false, false]);
    assert.equal(calls, 0);
    await pool.query("UPDATE test_clock SET at=at+interval '2 hours'");
    assert.deepEqual((await Promise.all([0, 1, 2, 3].map(n => ask(works, n)))).filter(Boolean).length, works ? 1 : 0);
    assert.equal(calls, 1);
  }
  // Another connection is selected on one server. It leaves the jobs to the other one, until the owner uses them there.
  const here = new Map([["x", "1"]]), there = new Map([["x", "1"]]);
  await transaction(pool, db => request(db, { scope: "s", clientId: "a", extensionId: "x", period: "2026-01-05" }, randomUUID(), 1, "ai"));
  assert.equal(await connect(pool, here, "s", async () => "another", value => value, hour).catch(error => error.reason), "connectionChanged");
  assert.equal((await pool.query("SELECT 1 FROM report_outages")).rowCount, 0);
  assert.equal(await takeNext(servers[0], here, "true", []), undefined);
  const ticket = await takeNext(servers[1], there, "true", []);
  assert.ok(ticket);
  await settle(pool, ticket, { to: "return" });
  await connected(pool, here, "s");
  assert.ok(await takeNext(servers[0], here, "true", []));
});
