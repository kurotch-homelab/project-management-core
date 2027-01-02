import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { hang } from "../test/databases.mjs";
import { createPool, transaction } from "../database/index.ts";
import { extensionScopeKey } from "../extensions/registry.ts";
import { at, clientA, clientB, extensionId, generationFixture, material, month, projectA, projectB, report } from "../test/generation-fixture.mjs";
import { startDueReports } from "./automatic.ts";
import { deleteMaterials } from "./material-store.ts";
import { reportStore } from "./postgres.ts";
import { takeNext } from "./queue.ts";
import { reportGeneration } from "./generation.ts";
import { reportRoutes } from "./routes.ts";

/*
 * Two whole servers, two devices and the owner in random orders, often at once, with outages, a broken extension and
 * servers that stop in the middle. What must hold is asked after every step. SERVER_TRIALS sets the number of orders.
 */
const trials = Number(process.env.SERVER_TRIALS ?? 600), groups = 6, limit = 2;
const minute = 60_000, hour = 60 * minute;
const start = Date.parse(at(month + "-16", "06:00"));
const days = [11, 12, 13, 14, 15].map(n => `${month}-${n}`);

function random(seed) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

test(`nothing goes wrong with two servers in ${trials} random orders`, { timeout: hang }, async t => {
  const seen = { completed: 0, automatic: 0, halted: 0, outages: 0, refused: 0, expired: 0 };
  let following = 0;
  // Each fixture brings a certificate of its own, and the process trusts the last one.
  let ready = Promise.resolve();
  async function group() {
    const before = ready, settled = Promise.withResolvers();
    ready = settled.promise;
    await before;
    const f = await generationFixture(t, {});
    const devices = [];
    for (const name of ["一台目", "二台目"]) {
      const pc = await f.device(name);
      const secret = pc.authorization.slice(7);
      devices.push({ pc, device: { deviceId: pc.deviceId, digest: createHash("sha256").update(secret).digest() } });
    }
    await f.assign("app-a", projectA);
    await f.assign("app-b", projectB);
    const { scope: project } = await (await f.request("/v1/projects")).json();
    const scope = { ...project, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT }, key = extensionScopeKey(scope);
    await f.pool.query("CREATE TABLE test_clock (at timestamptz NOT NULL)");
    await f.pool.query("INSERT INTO test_clock VALUES ($1)", [new Date(start)]);
    await f.pool.query("CREATE OR REPLACE FUNCTION public.report_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT at FROM public.test_clock'");
    for (const { pc } of devices) await pc.materials(...days.flatMap((date, n) => [material("a" + n, "A社の作業", { at: at(date, "10:00") }), material("b" + n, "B社の作業", { workspace: "app-b", at: at(date, "10:00") })]));
    for (const { pc } of devices) assert.equal(await pc.claim(), null);
    await f.pool.query("CREATE TABLE kept AS SELECT * FROM report_materials");
    const pools = [0, 1].map(() => createPool({ connectionString: f.url.href, max: 4 }, () => {}));
    t.after(() => Promise.all(pools.map(pool => pool.end())));

    settled.resolve();

    for (let trial = following++; trial < trials; trial = following++) {
      const next = random(0x77aa1 + trial), pick = values => values[Math.floor(next() * values.length)], log = [];
      for (const table of ["report_summaries", "report_runs", "report_originals", "report_jobs", "report_outages", "report_materials"]) await f.pool.query("DELETE FROM " + table);
      await f.pool.query("INSERT INTO report_materials SELECT * FROM kept");
      await f.pool.query("UPDATE report_materials SET received_at=$1", [new Date(start - hour)]);
      await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01',enabled=true"); await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
      let now = start;
      const move = async ms => { now += ms; await f.pool.query("UPDATE test_clock SET at=$1", [new Date(now)]); };
      await move(0);
      const world = { catalog: true, time: true, broken: "", version: 1 };
      const calls = { catalog: 0, generate: 0 };
      const reports = { get version() { return String(world.version); },
        months() { if (world.broken === "months") return ["いつか"]; return [month]; },
        async read() { if (world.broken === "read") throw new Error("架空の障害"); return []; },
        generate() { calls.generate++; if (world.broken === "generate") throw new Error("架空の不具合"); return "箇条書き"; } };
      const clients = [{ id: clientA, name: "架空A社" }, { id: clientB, name: "架空B社" }], projects = [{ id: projectA, name: "A" }, { id: projectB, name: "B" }];
      const resolve = async () => { calls.catalog++; if (!world.catalog) throw new Error("架空の停止"); return { scope, clients, projects, timeZone: "Asia/Tokyo", check() {} }; };
      const source = { async prepare() { if (!world.time) throw new Error("架空の停止"); return []; }, async read() { if (!world.time) throw new Error("架空の停止"); return { rows: [], work: [] }; } };
      const providers = new Map([[extensionId, { reports, source }]]);
      const build = pool => { const versions = new Map([[extensionId, String(world.version)]]), store = reportStore(pool, versions);
        return { pool, versions, generation: reportGeneration(pool, providers, versions, resolve), store, ...reportRoutes(providers, store, resolve, () => { throw new Error(); }, pool, versions) }; };
      let servers = pools.map(build);
      const due = server => startDueReports(server.pool, providers, server.versions, resolve, { limit });
      const runs = [], stopped = new Set();
      const target = () => ({ scope: key, clientId: pick([clientA, clientB]), extensionId, period: pick([...days, month]) });
      const settingOf = async client => (await f.pool.query("SELECT version FROM client_extensions WHERE client_id=$1", [client])).rows[0].version;
      const quiet = promise => promise.catch(error => { if (!/架空の停止/.test(error?.message)) throw error; });

      const steps = {
        async bullets(server) { const at = target(); await server.store.reserve(at, crypto.randomUUID(), await settingOf(at.clientId), () => {}, "bullets"); },
        async ai(server) { const at = target(); await server.store.reserve(at, crypto.randomUUID(), await settingOf(at.clientId), () => {}, "ai"); },
        async claim(server) { const { device } = pick(devices), run = await server.generation.claim(device, ["claude"]); if (run) runs.push({ device, run }); },
        async result(server) { if (!runs.length) return; const { device, run } = pick(runs);
          const done = await server.generation.result(device, run.jobId, run.lease, next() < 0.8 ? { text: report("本文") } : { error: pick(["timeout", "failed", "limitReached"]) }); if (!done) seen.refused++; },
        async heartbeat(server) { if (runs.length) { const { device, run } = pick(runs); await server.generation.heartbeat(device, run.jobId, run.lease); } },
        lapse: server => server.generation.lapse(), save: server => server.generation.finishReceived(), expire: server => server.generation.expire(), resume: server => server.resume(), due,
        async cancel(server) { const { rows: [job] } = await f.pool.query("SELECT * FROM report_jobs WHERE state='pending' AND method='ai' LIMIT 1");
          if (job) await server.store.change({ scope: key, clientId: job.client_id, extensionId, period: job.period }, job.id, await settingOf(job.client_id), pick(["cancel", "bullets"]), () => {}).catch(error => { if (error.status !== 409) throw error; }); },
        delete: server => deleteMaterials(server.pool, scope, pick(["app-a", "app-b"])),
        // A server that stops right after it has taken a job.
        async stop(server) { const ticket = await takeNext(server.pool, server.versions, "true", []); if (ticket) stopped.add(ticket.worker); },
      };
      const weights = ["bullets", "ai", "ai", "claim", "claim", "claim", "result", "result", "result", "heartbeat", "lapse", "save", "save", "expire", "resume", "resume", "due", "due", "cancel", "delete", "stop"];
      const ended = new Map();
      async function check() {
        const fail = `trial ${trial}\n${log.join("\n")}`;
        // A returned text is saved in the background, so everything is read at one moment.
        const [jobs, running, originals, now] = await transaction(f.pool, async db => [(await db.query("SELECT * FROM report_jobs")).rows,
          (await db.query("SELECT id,job_id FROM report_runs WHERE state IN ('running','received')")).rows, (await db.query("SELECT job_id FROM report_originals")).rows,
          (await db.query("SELECT at FROM test_clock")).rows[0].at], { begin: "BEGIN ISOLATION LEVEL REPEATABLE READ" });
        assert.equal(new Set(running.map(row => row.job_id)).size, running.length, fail);
        assert.equal(new Set(originals.map(row => row.job_id)).size, originals.length, fail);
        const texts = new Set(originals.map(row => row.job_id));
        for (const job of jobs) {
          assert.equal(job.state === "completed", texts.has(job.id), fail);
          assert.equal(new Set(job.halted).size, job.halted.length, fail);
          const run = running.find(row => row.job_id === job.id);
          const over = !["pending", "planned"].includes(job.state);
          assert.ok(!(over && run), fail);
          if (job.stage === "write" && job.worker_until > now && !over && run) assert.ok(job.worker === run.id || stopped.has(job.worker), fail);
          if (ended.has(job.id)) assert.equal(JSON.stringify(job), ended.get(job.id), fail); else if (over) ended.set(job.id, JSON.stringify(job));
        }
        const starts = jobs.filter(job => job.started_at).map(job => new Date(job.started_at.getTime() + 9 * hour).toISOString().slice(0, 10));
        for (const date of new Set(starts)) assert.ok(starts.filter(value => value === date).length <= limit, fail);
        const planned = jobs.filter(job => job.planned_at).map(job => job.client_id + job.period);
        assert.equal(new Set(planned).size, planned.length, fail);
      }
      for (let step = 0; step < 22; step++) {
        const roll = next();
        if (roll < 0.2) { const ms = pick([20_000, minute, 4 * minute, 20 * minute, hour, 18 * hour]); log.push("+" + ms / minute); await move(ms); }
        else if (roll < 0.3) {
          const change = pick(["catalog", "time", "broken", "fixed", "setting"]);
          if (change === "catalog" || change === "time") world[change] = !world[change];
          if (change === "broken") world.broken = pick(["months", "read", "generate"]);
          if (change === "fixed") { world.broken = ""; world.version++; servers = pools.map(build); }
          if (change === "setting") await f.pool.query("UPDATE client_extensions SET version=version+1 WHERE client_id=$1", [pick([clientA, clientB])]);
          log.push(change + JSON.stringify(world));
        } else if (next() < 0.5) {
          const names = [pick(weights), pick(weights)];
          log.push(names.join(" | "));
          await Promise.all(names.map((name, n) => quiet(Promise.resolve(steps[name](servers[n])))));
        } else { const name = pick(weights), n = pick([0, 1]); log.push(name + n); await quiet(Promise.resolve(steps[name](servers[n]))); }
        await check();
      }
      // While the catalog is away, it is asked once for all jobs and then not before its turn.
      await move(2 * hour);
      const healthy = { ...world };
      Object.assign(world, { catalog: false, time: true, broken: "" });
      await f.pool.query("DELETE FROM report_outages");
      for (let n = 0; n < 2; n++) await steps.ai(servers[0]);
      calls.catalog = 0;
      for (let round = 0; round < 3; round++) for (const server of servers) { await quiet(server.resume()); await quiet(server.generation.finishReceived()); await quiet(due(server)); await server.generation.claim(devices[0].device, ["claude"]); }
      assert.ok(calls.catalog <= 2, `trial ${trial}: asked ${calls.catalog} times\n${log.join("\n")}`);
      if ((await f.pool.query("SELECT 1 FROM report_outages")).rowCount) seen.outages++;
      seen.halted += (await f.pool.query("SELECT 1 FROM report_jobs WHERE halted<>'{}'")).rowCount;

      // Everything works, with a new version of the extension. Whatever is left gets done within a few hours.
      Object.assign(world, healthy, { catalog: true, time: true, broken: "" });
      world.version++;
      servers = pools.map(build);
      for (let round = 0; round < 30; round++) {
        await move(hour);
        for (const server of servers) { await server.generation.lapse(); await server.resume(); await server.generation.finishReceived(); }
        for (const { device } of devices) for (let run; (run = await servers[round % 2].generation.claim(device, ["claude", "codex"]));) await servers[1 - round % 2].generation.result(device, run.jobId, run.lease, { text: report("本文") });
        await Promise.all(servers.map(server => server.generation.finishReceived()));
        if (!(await f.pool.query("SELECT 1 FROM report_jobs WHERE state='pending'")).rowCount) break;
      }
      await check();
      const { rows: left } = await f.pool.query("SELECT state,stage,reason,attempts,halted,worker FROM report_jobs WHERE state='pending'");
      assert.deepEqual(left, [], `trial ${trial}\n${log.join("\n")}`);
      const { rows: [sum] } = await f.pool.query("SELECT count(*) FILTER (WHERE state='completed')::int AS completed,count(started_at)::int AS automatic,count(*) FILTER (WHERE reason='expired')::int AS expired FROM report_jobs");
      for (const name of Object.keys(sum)) seen[name] += sum[name];
    }
  }
  await Promise.all(Array.from({ length: groups }, group));
  t.diagnostic(JSON.stringify(seen));
  if (trials >= 200) for (const name of ["completed", "automatic", "halted", "outages", "refused"]) assert.ok(seen[name] > trials / 10, JSON.stringify(seen));
});
