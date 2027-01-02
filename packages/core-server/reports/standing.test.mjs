import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { reportBasisState } from "@project-management/core-server/extensions/host";
import { createPool } from "../database/index.ts";
import { blocked, earlierEnded, hang, reached } from "../test/databases.mjs";
import { readLimitMs } from "./entries.ts";
import { lockCandidates, scopeKey } from "../sync/scope.ts";
import { at, clientA, clientB, day, extensionId, generationFixture, hash, material, month, projectA, projectB, report } from "../test/generation-fixture.mjs";

// Only the workspace that moves ever carries this. Nothing made for the first company after the move may contain it.
const mark = "印MOVER";
const moving = "00000000-0000-4000-8000-000000000036";
const thisMonth = new Date(Date.parse(month + "-28T00:00:00Z") + 5 * 86400_000).toISOString().slice(0, 7);
const date = n => `${month}-${n}`;

/** A writer that repeats everything it should not. */
const echo = prompt => report(`[[P1]]\n作業のまとめ ${prompt.includes(mark) ? mark : ""}`);

async function world(t, options = {}, reports = {}) {
  const seen = { prompts: [], finished: [] };
  const hooks = {};
  const f = await generationFixture(t, { reports: {
    async prompt(context) { seen.prompts.push(JSON.stringify(context)); await hooks.prompt?.(); return context.instructions; },
    finish(context, text, sections, overview) { seen.finished.push(JSON.stringify([context, text, sections, overview])); hooks.finish?.(); return text; },
    ...reports,
  }, ...options });
  f.upstream.extraProjects.push({ id: moving, name: "移る案件", is_archived: false, is_billable: true, client_id: null });
  await f.membership(moving, { "2020-01-01": clientA });
  const first = await f.device("一台目", ["app-a", "mover"]), second = await f.device("二台目", ["app-a"]);
  await f.assign("app-a", projectA);
  await f.assign("mover", moving);
  return { f, seen, hooks, first, second };
}

async function write(f, pc, client, period) {
  const id = await f.draft(client, period);
  // The device asks as long as there is something to write. What it returned is saved in the background meanwhile.
  return reached(async () => {
    const job = await f.job(client, period, id);
    if (job.state !== "pending") return job;
    const run = await pc.claim();
    if (run) assert.equal(await pc.result(run, { text: echo(run.prompt) }), 204);
    return job;
  }, job => job.state !== "pending");
}

const words = { id: "00000000-0000-4000-8000-000000000901", project_id: moving, type: "work", billable: true, description: mark + " の説明" };
const entryOn = (n, extra = {}) => ({ ...words, start: at(date(n), "11:00"), end: at(date(n), "12:00"), ...extra });
const more = (name, when) => material(name, "A社の作業", { at: when });
const ofDay = ["records deleted"];
const fromPlaces = ["assigned to the other company", "left out", "membership corrected back in time", "month no longer granted", "device revoked"];
const fromEntries = ["membership corrected back in time", "month no longer granted", "entry given to another project", "entry dated into the time of the other company", "entry deleted"];

const scenarios = {
  "the materials of a day": { period: day, steps: 0, changes: [...fromPlaces, ...ofDay], async seed({ first }) {
    await first.materials(more("a", at(day, "10:00")), material("m", mark + " の依頼", { workspace: "mover", at: at(day, "11:00") }));
  } },
  "a described time entry of a day": { period: day, steps: 0, changes: fromEntries, entries: [entryOn(15)], async seed({ first }) {
    await first.materials(more("a", at(day, "10:00")));
  } },
  "a month with a daily report and summaries": { period: month, steps: 2, changes: fromPlaces, async seed({ f, first }) {
    await first.materials(material("d", mark + " の日報になる依頼", { workspace: "mover", at: at(date(10), "11:00") }), more("a", at(day, "10:00")),
      material("m", mark + " の要約になる依頼", { workspace: "mover", at: at(date(16), "11:00") }));
    assert.ok((await write(f, first, clientA, date(10))).original.body.includes(mark));
  } },
  "a month with a daily report of a time entry": { period: month, steps: 1, changes: fromEntries, entries: [entryOn(10)], async seed({ f, first }) {
    await first.materials(more("a", at(day, "10:00")));
    assert.ok((await write(f, first, clientA, date(10))).original.body.includes(mark));
  } },
  "a month with bullets of a time entry": { period: month, steps: 1, changes: fromEntries, entries: [entryOn(10)], async seed({ f, first }) {
    await first.materials(more("a", at(day, "10:00")));
    assert.ok((await f.settled(clientA, date(10), await f.draft(clientA, date(10), "bullets"))).original.body.includes(mark));
  } },
};

/** `locked` changes wait for a decision that is being made. Entries and grants cannot, so they are looked at last. */
const changes = {
  "assigned to the other company": { locked: true, apply: ({ f }) => f.assign("mover", projectB) },
  "left out": { locked: true, apply: ({ f }) => f.assign("mover", moving, true) },
  "membership corrected back in time": { locked: true, async apply({ f }) {
    const { scope } = await (await f.request("/v1/projects")).json();
    assert.equal((await f.request("/v1/projects", "PUT", { scope, projectId: moving, from: "2020-01-02", clientId: clientB, version: 1 })).status, 204);
  } },
  "month no longer granted": { grants: true, async apply({ f }) { f.offered.months = () => [thisMonth]; } },
  "device revoked": { locked: true, revokes: true, async apply({ first }) { assert.equal((await first.revoke()).status, 204); } },
  "records deleted": { locked: true, deletes: true, async apply({ f }) { assert.equal((await f.request("/v1/workspaces/delete-materials", "POST", { workspace: "mover" })).status, 200); } },
  "entry given to another project": { entry: true, async apply({ f }) { f.upstream.entries = f.upstream.entries.map(row => ({ ...row, project_id: projectB })); } },
  "entry dated into the time of the other company": { entry: true, async apply({ f }) { f.upstream.entries = f.upstream.entries.map(() => entryOn(26)); } },
  "entry deleted": { entry: true, async apply({ f }) { f.upstream.entries = []; } },
};

const moments = ["before the claim", "while the claim resolves the session", "before the claim reads the entries", "after the claim read the entries", "while the prompt is written",
  "after the claim", "after the result arrived", "while saving waits for the period", "before saving reads the entries", "after saving read the entries", "while the text is finished", "after the draft was saved"];
const [beforeClaim, whileResolving, claimReads, claimRead, whilePrompting, afterClaim, afterResult, whileWaiting, saveReads, saveRead, whileFinishing, afterSaving] = moments;
const tables = ["report_materials", "report_summaries", "report_runs", "report_revisions", "report_originals", "report_outages", "report_generators", "workspace_assignments", "project_history", "report_jobs"];
const waiting = async f => (await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%'")).rowCount > 0;

/** A connection of its own that holds what the test asks for. */
async function holder(t, f) {
  const pool = createPool({ connectionString: f.url.href, max: 1 });
  const db = await pool.connect();
  t.after(() => { db.release(true); return pool.end(); });
  return db;
}

for (const [scenario, { period, steps, entries = [], changes: applicable, seed }] of Object.entries(scenarios)) {
  test(`no moment lets the other company in: ${scenario}`, { timeout: hang }, async t => {
    const w = await world(t);
    const { f, seen, hooks, first, second } = w;
    f.upstream.entries = entries;
    await f.membership(moving, { "2020-01-01": clientA, [date(25)]: clientB });
    await seed(w);
    const db = await holder(t, f);
    const { rows: [{ scope }] } = await f.pool.query("SELECT scope FROM client_extensions LIMIT 1");
    for (const table of tables) await f.pool.query(`CREATE TABLE kept_${table} AS SELECT * FROM ${table}`);
    const { months } = f.offered;
    async function restore() {
      for (const name of Object.keys(hooks)) delete hooks[name];
      f.offered.months = months;
      f.upstream.entries = entries;
      f.upstream.entriesRead = undefined;
      // Nothing of an earlier case may still be at work, or it would belong to this one.
      await f.alone();
      await earlierEnded(f.pool);
      for (const table of tables) await f.pool.query(`DELETE FROM ${table}`);
      for (const table of tables.toReversed()) await f.pool.query(`INSERT INTO ${table} SELECT * FROM kept_${table}`);
      await f.pool.query("UPDATE sync_devices SET revoked_at=NULL");
    }
    const cases = [["nothing changes", null, null], ...applicable.flatMap(name => moments.map(moment => [name, changes[name], moment]))];
    for (const [name, change, moment] of cases) await t.test(moment ? `${name}, ${moment}` : name, async () => {
      await restore();
      let changing;
      const apply = () => { changing ??= change.apply(w); return changing; };
      const when = async value => { if (moment === value) await apply(); };
      const id = await f.draft(clientA, period);
      for (let n = 0; n < steps; n++) {
        const run = await first.claim();
        assert.ok(run);
        assert.equal(await first.result(run, { text: report(`要約 ${run.prompt.includes(mark) ? mark : ""}`) }), 204);
      }
      await when(beforeClaim);
      if (moment === whileResolving) {
        const held = f.holdMembership();
        void held.reached.then(apply).finally(held.release);
      }
      /** The change is made now. One that the owner makes here has to wait until the decision is committed. */
      const during = async () => {
        let done = false;
        const applying = apply().then(() => { done = true; });
        if (!change.locked) return applying;
        await f.until(async () => done || await blocked(f.pool) > 0, Boolean);
        assert.equal(done, false, "waits for the decision that is being made");
      };
      const atRead = when => { f.upstream.entriesRead = async now => { if (now === when) { f.upstream.entriesRead = undefined; await during(); } }; };
      if (moment === claimReads) atRead("before");
      if (moment === claimRead) atRead("after");
      if (moment === whilePrompting) hooks.prompt = async () => { delete hooks.prompt; await during(); };
      if (moment === whileFinishing) hooks.finish = () => { delete hooks.finish; void apply(); };
      const revokedEarly = change?.revokes && [beforeClaim, whileResolving].includes(moment);
      let run = revokedEarly ? (await first.send("/v1/device-generation/claim", { ...first.base, providers: ["claude"] }), null) : await first.claim();
      await changing;
      // What was complete before the entries were read never leaves the server. Neither does a month that lost its grant.
      if (run && moment && moments.indexOf(moment) <= (change.entry ? 2 : change.grants ? 4 : 1)) assert.ok(!run.prompt.includes(mark));
      await when(afterClaim);
      const row = async () => (await f.pool.query("SELECT state,reason FROM report_jobs WHERE id=$1", [id])).rows[0];
      if (run) {
        if (moment === afterResult) await f.pool.query("UPDATE report_jobs SET worker=gen_random_uuid(),worker_until=clock_timestamp()+interval '1 hour' WHERE id=$1", [id]);
        if (moment === whileWaiting) {
          await db.query("BEGIN");
          await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([scope, clientA, extensionId, period])]);
        }
        if (moment === saveReads) atRead("before");
        if (moment === saveRead) atRead("after");
        assert.ok([204, 401, 409].includes(await first.result(run, { text: echo(run.prompt) })));
        if (moment === afterResult) {
          await apply();
          await f.pool.query("UPDATE report_jobs SET worker=NULL,worker_until=NULL WHERE id=$1", [id]);
          f.restart({ tickMs: 10 });
          await f.login();
        } else if (moment === whileWaiting) {
          await f.until(() => waiting(f), Boolean);
          // However short the wait is. Nothing is decided from what was read before it.
          let done = false;
          void apply().then(() => { done = true; });
          await f.until(async () => done || await blocked(f.pool) > 1, Boolean);
          await db.query("COMMIT");
          await changing;
        }
        if (!change || moments.indexOf(moment) > 6) await f.until(row, value => value.state !== "pending" || value.reason);
        await when(afterSaving);
        await changing;
      }
      // From here on everything happens after the change.
      const before = { prompts: seen.prompts.length, finished: seen.finished.length };
      const later = [], responses = [];
      while ((await row()).state === "pending") {
        const pc = change?.revokes ? second : first;
        const next = await pc.claim();
        if (!next) { await delay(10); continue; }
        later.push(next.prompt);
        assert.equal(await pc.result(next, { text: next.prompt.includes("案件は [[P1]] のような") ? echo(next.prompt) : report(`要約 ${next.prompt.includes(mark) ? mark : ""}`) }), 204);
      }
      const { rows: [original] } = await f.pool.query("SELECT body FROM report_originals WHERE job_id=$1", [id]);
      const marked = !!original?.body.includes(mark);
      if (!change) { assert.ok(marked, "the writer repeats what it is given"); return; }
      // Only a draft that was saved before the change may still have it.
      const late = moments.indexOf(moment);
      const earlier = moment === afterSaving || (change.locked ? late >= 7 : change.entry ? late >= 9 : false);
      if (change.revokes) {
        const { rows: [writer] } = await f.pool.query("SELECT device_id FROM report_runs WHERE job_id=$1 AND final AND state='completed'", [id]);
        assert.equal(writer.device_id, earlier ? first.deviceId : second.deviceId);
        return;
      }
      assert.equal(marked, earlier);
      const clean = () => { for (const text of [...later, ...responses, ...seen.prompts.slice(before.prompts), ...seen.finished.slice(before.finished)]) assert.ok(!text.includes(mark), text.slice(Math.max(0, text.indexOf(mark) - 300), text.indexOf(mark) + 50)); };
      if (change.grants) {
        assert.equal((await row()).state, earlier ? "completed" : "denied");
        const made = await write(f, first, clientA, thisMonth + "-03");
        responses.push(JSON.stringify(made));
        clean();
        return;
      }
      assert.equal((await row()).state, "completed");
      const job = await f.job(clientA, period, id);
      const evidence = await (await f.act(clientA, period, id, "/materials")).json();
      const review = await (await f.act(clientA, period, id, "")).json();
      // What happened to a time entry is only known where it is kept, so the saved draft cannot say.
      const moved = (earlier && !!change.locked && !change.deletes) || undefined;
      assert.deepEqual([job.moved, review.moved], [moved, moved]);
      if (change.deletes) assert.deepEqual([evidence.hidden, evidence.materials.filter(row => row.text === null).length], [0, earlier ? 1 : 0]);
      else if (entries.length === 0) assert.equal(evidence.hidden > 0, earlier);
      if (moved) {
        assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1 })).status, 409);
        assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1, moved: true })).status, 204);
        assert.ok(job.original.body.includes(mark), "the draft stays as it was");
      } else if (earlier) {
        // The list does not know about entries. Opening the draft and approving it look them up.
        assert.equal((await (await f.act(clientA, period, id, "/standing")).json()).time, change.entry ? "changed" : "current");
        if (change.entry) assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1 })).status, 409);
        assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1, ...(change.entry && { moved: true }) })).status, 204);
      }
      if (earlier) { delete job.original; review.revisions = []; }
      responses.push(JSON.stringify([job, review, evidence]));
      // Whatever is made next reads neither the record nor the drafts that came from it, even if they were approved.
      // A saved daily report the owner kept may still be read by its month after its records were deleted.
      for (const next of change.deletes && earlier ? [thisMonth + "-03"] : [period, month, thisMonth + "-03"]) {
        if (next.length === 10) await first.materials(more("next" + next, at(next, "15:00")));
        const made = await write(f, first, clientA, next);
        responses.push(JSON.stringify(made));
        assert.equal(made.state, "completed");
      }
      const bullets = await f.settled(clientA, period, await f.draft(clientA, period, "bullets"));
      responses.push(JSON.stringify(bullets));
      clean();
    });
  });
}

test("no moment lets a moved entry into bullets", { timeout: hang }, async t => {
  const given = [];
  const hooks = {};
  const { f, seen } = await world(t, {}, { async generate(input) { given.push(JSON.stringify(input)); await hooks.generate?.(); return input.materials.map(row => row.text).join("\n") || "なし"; } });
  await f.membership(moving, { "2020-01-01": clientA, [date(25)]: clientB });
  const db = await holder(t, f);
  const { rows: [{ scope }] } = await f.pool.query("SELECT scope FROM client_extensions LIMIT 1");
  const { months } = f.offered;
  const places = ["before", "before the first read", "after the first read", "while generating", "while waiting", "before the last read", "after the last read", "after"];
  for (const name of fromEntries) for (const moment of places) await t.test(`${name}, ${moment}`, async () => {
    const change = changes[name];
    f.offered.months = months;
    f.upstream.entries = [entryOn(15)];
    await f.membership(moving, { "2020-01-01": clientA, [date(25)]: clientB });
    await f.pool.query("UPDATE project_history SET version=1");
    if (moment === "before" && !change.grants) await change.apply({ f });
    let changing, reads = 0;
    if (moment === "while generating") hooks.generate = async () => { delete hooks.generate; await change.apply({ f }); given.length = 0; };
    const read = { "before the first read": [1, "before"], "after the first read": [1, "after"], "before the last read": [2, "before"], "after the last read": [2, "after"] }[moment];
    f.upstream.entriesRead = read && (async when => {
      if (when === "before") reads++;
      if (changing || reads !== read[0] || when !== read[1]) return;
      let done = false;
      changing = change.apply({ f }).then(() => { done = true; });
      if (!change.locked) return changing;
      await f.until(async () => done || await blocked(f.pool) > 0, Boolean);
      assert.equal(done, false);
    });
    if (moment === "while waiting") {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([scope, clientA, extensionId, day])]);
    }
    given.length = 0;
    const id = await f.draft(clientA, day, "bullets");
    if (moment === "while waiting") {
      await f.until(() => waiting(f), Boolean);
      let done = false;
      changing = change.apply({ f }).then(() => { done = true; });
      await f.until(async () => done || await blocked(f.pool) > 1, Boolean);
      given.length = 0;
      await db.query("COMMIT");
      await changing;
    }
    const state = await f.until(async () => (await f.pool.query("SELECT j.state,o.body,j.basis FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id WHERE j.id=$1", [id])).rows[0], row => row.state !== "pending");
    await changing;
    const earlier = moment === "after" || (moment === "before" && !!change.grants) || (moment === "before the last read" && !!change.locked) || (moment === "after the last read" && !change.grants);
    assert.equal(!!state.body?.includes(mark), earlier);
    assert.equal(state.state, change.grants && !earlier ? "denied" : "completed");
    if (["before", "before the first read", "while generating"].includes(moment) && !earlier && !(change.locked && moment !== "before")) assert.ok(given.every(text => !text.includes(mark)));
  });
  assert.equal(seen.prompts.length, 0);

});

test("postponed bullets go on by themselves, also on another server", { timeout: hang }, async t => {
  const hooks = {};
  let generated = 0;
  const { f } = await world(t, {}, { async generate(input) { generated++; hooks.generate?.(); return input.materials.map(row => row.text).join("\n") || "なし"; } });
  f.upstream.entries = [entryOn(15)];
  const row = async id => (await f.pool.query("SELECT j.state,j.reason,j.worker,o.body FROM report_jobs j LEFT JOIN report_originals o ON o.job_id=j.id WHERE j.id=$1", [id])).rows[0];
  for (const restarted of [false, true]) {
    if (!restarted) f.restart({ tickMs: 20 });
    await f.login();
    generated = 0;
    // Only the second read fails: the text is there, but may not be saved unchecked.
    hooks.generate = () => { delete hooks.generate; f.upstream.fail = true; };
    const id = await f.draft(clientA, day, "bullets");
    await f.until(() => row(id), value => value.reason === "sourceUnavailable" && value.worker === null);
    await f.worked();
    assert.equal((await row(id)).state, "pending");
    if (restarted) f.restart({ tickMs: 20 });
    f.upstream.fail = false;
    // Nobody asks for the history. The database alone tells.
    const done = await f.until(() => row(id), value => value.state !== "pending");
    assert.deepEqual([done.state, done.body.includes(mark), generated > 1], ["completed", true, true]);
  }
  assert.equal((await f.pool.query("SELECT 1 FROM report_originals")).rowCount, 2);
});

/** The time record service fails for every day but the ones named. `reads` counts the attempts. */
function partOutage(f, healed) {
  const reads = new Map();
  f.upstream.entriesRead = (moment, from) => {
    if (moment !== "before") return;
    const period = new Date(Date.parse(from) + (7 * 24 + 9) * 3600_000).toISOString().slice(0, 10);
    reads.set(period, (reads.get(period) ?? 0) + 1);
    if (!healed.has(period)) throw new Error("架空の障害");
  };
  return reads;
}

test("bullets that keep failing do not hide one that can be read again", { timeout: hang }, async t => {
  const healed = new Set(), retryMs = 200;
  const { f } = await world(t, { timing: { tickMs: 3_600_000, retryMs } });
  const reads = partOutage(f, healed);
  f.upstream.entries = [entryOn(11)];
  for (let n = 0; n < 53; n++) await f.draft(clientA, date(10), "bullets");
  const last = await f.draft(clientA, date(11), "bullets");
  const waitingJobs = async () => (await f.pool.query("SELECT count(*)::int AS count FROM report_jobs WHERE state='pending' AND reason='sourceUnavailable' AND worker IS NULL AND attempts=1")).rows[0].count;
  await f.until(waitingJobs, count => count === 54);
  healed.add(date(11));
  const before = reads.get(date(10));
  f.restart({ tickMs: 20, retryMs });
  // Nobody opens the history. Only the database is asked.
  const row = async () => (await f.pool.query("SELECT state FROM report_jobs WHERE id=$1", [last])).rows[0];
  await f.until(row, job => job.state === "completed");
  const { rows } = await f.pool.query("SELECT job_id,version,body FROM report_originals");
  assert.deepEqual(rows.map(({ job_id, version }) => [job_id, version]), [[last, 1]]);
  assert.ok(rows[0].body.includes(mark));
  assert.equal((await f.pool.query("SELECT 1 FROM report_jobs WHERE state='pending' AND period=$1", [date(10)])).rowCount, 53);
  await f.until(() => reads.get(date(10)), count => count > before);
  // Each failure waits longer than the one before.
  const { rows: waits } = await f.until(() => f.pool.query("SELECT attempts,extract(epoch FROM next_attempt_at-clock_timestamp())*1000 AS wait FROM report_jobs WHERE state='pending' AND worker IS NULL AND attempts>=3"), ({ rows }) => rows.length);
  assert.ok(waits.every(({ attempts, wait }) => wait <= retryMs * 2 ** (attempts - 1)));
});

test("jobs a claim cannot prepare do not keep a device from the others", { timeout: hang }, async t => {
  const healed = new Set();
  // The failed ones are due again at once, so only the order decides.
  const { f, first } = await world(t, { timing: { tickMs: 3_600_000, retryMs: 1 } });
  partOutage(f, healed);
  const days = [10, 11, 12, 13].map(date);
  for (const period of days) await first.materials(more("a" + period, at(period, "10:00")));
  for (let n = 0; n < 12; n++) await f.draft(clientA, days[n % 3]);
  const last = await f.draft(clientA, days[3]);
  // A claim tries three jobs.
  const rounds = async most => {
    for (let n = 1; n <= most; n++) { const run = await first.claim(); if (run) return run; }
    assert.fail("The device never got the job it can do");
  };
  healed.add(days[3]);
  const run = await rounds(5);
  assert.equal((await f.pool.query("SELECT job_id FROM report_runs WHERE state='running'")).rows[0].job_id, last);
  await f.act(clientA, days[3], last, "/generation", { action: "cancel" });
  assert.equal(await first.heartbeat(run), 409);

  // The same for one that had failed like the others and can be read again.
  healed.clear();
  const again = await f.draft(clientA, days[3]);
  for (let n = 0; n < 5; n++) assert.equal(await first.claim(), null);
  healed.add(days[3]);
  await rounds(6);
  assert.equal((await f.pool.query("SELECT job_id FROM report_runs WHERE state='running'")).rows[0].job_id, again);
});

test("received texts that cannot be checked do not keep another from becoming a draft", { timeout: hang }, async t => {
  const days = [10, 11, 12].map(date), healed = new Set(days);
  const { f, first } = await world(t, { timing: { tickMs: 3_600_000, retryMs: 100 } });
  partOutage(f, healed);
  const ids = [];
  for (const period of days) {
    await first.materials(more("a" + period, at(period, "10:00")));
    ids.push(await f.draft(clientA, period));
    healed.add(period);
    const run = await first.claim();
    healed.delete(period);
    assert.equal(await first.result(run, { text: report(`[[P1]]\n${period} の本文`) }), 204);
    await f.until(async () => (await f.pool.query("SELECT reason FROM report_jobs WHERE id=$1", [ids.at(-1)])).rows[0].reason, reason => reason === "sourceUnavailable");
  }
  healed.add(days[2]);
  f.restart({ tickMs: 20, retryMs: 100 });
  const state = async id => (await f.pool.query("SELECT state FROM report_jobs WHERE id=$1", [id])).rows[0].state;
  await f.until(() => state(ids[2]), value => value === "completed");
  assert.deepEqual([await state(ids[0]), await state(ids[1])], ["pending", "pending"]);
});

test("an extension that always fails ends the draft with that reason, one that recovers does not", { timeout: hang }, async t => {
  let read = async () => [], generate = () => "本文";
  const { f, first } = await world(t, { timing: { tickMs: 10, retryMs: 10 } }, { read: (...args) => read(...args), generate: input => generate(input) });
  await first.materials(more("a", at(day, "10:00")));
  const end = async () => {
    const id = await f.draft(clientA, day, "bullets");
    const row = await f.until(() => f.job(clientA, day, id), job => job.state !== "pending" || job.halted);
    return [row.state, row.halted ?? null];
  };
  const mistakes = [() => { throw new TypeError("架空の書き間違い"); }, () => "配列ではない"];
  for (const mistake of mistakes) { read = async () => mistake(); assert.deepEqual(await end(), ["pending", "extensionReadFailed"]); }
  // What looks like an outage is tried six times before it counts as broken.
  let calls = 0;
  read = async () => { calls++; throw new Error("架空の障害"); };
  assert.deepEqual(await end(), ["pending", "extensionReadFailed"]);
  // However often its turn comes.
  const turn = async () => { await f.pool.query("UPDATE report_jobs SET next_attempt_at=(SELECT report_clock()) WHERE state='pending'"); await f.worked(); };
  await turn();
  assert.equal(calls, 6);
  calls = 0;
  read = async () => { if (++calls < 4) throw new TypeError("fetch failed", { cause: new Error("架空の切断") }); return []; };
  assert.deepEqual(await end(), ["completed", null]);
  let made = 0;
  for (const broken of [() => { made++; throw new Error("架空の不具合"); }, () => { made++; return 1; }]) { generate = broken; assert.deepEqual(await end(), ["pending", "extensionFailed"]); }
  await turn();
  assert.equal(made, 2);
  // A new request takes the place of one that is halted. The last one goes on by itself with the next version.
  const states = async () => (await f.jobs(clientA, day)).map(job => job.state + (job.halted ? "!" : ""));
  assert.deepEqual(await states(), ["pending!", "failed", "completed", "failed", "failed", "failed"]);
  generate = () => "直した本文";
  f.restart({ tickMs: 10, retryMs: 10 });
  await f.login();
  await turn();
  assert.equal((await states())[0], "pending!");
  f.offered.version = "2";
  f.restart({ tickMs: 10, retryMs: 10 });
  await f.login();
  await f.until(states, all => all[0] === "completed");
  // The service itself may be away for as long as it likes.
  f.upstream.entriesRead = () => { throw new Error("架空の障害"); };
  const id = await f.draft(clientA, day, "bullets");
  const waits = async () => (await f.pool.query("SELECT state,attempts FROM report_jobs WHERE id=$1", [id])).rows[0];
  await f.until(waits, row => row.attempts >= 7);
  assert.equal((await waits()).state, "pending");
});

test("outages of the time record service are not held against the extension", { timeout: hang }, async t => {
  let calls = 0, breaks = 0;
  const { f } = await world(t, { timing: { tickMs: 10, retryMs: 10 } }, { async read() { calls++; if (breaks-- > 0) throw new Error("架空の障害"); return []; } });
  const row = async id => (await f.pool.query("SELECT state,attempts,faults FROM report_jobs WHERE id=$1", [id])).rows[0];
  f.upstream.entriesRead = () => { throw new Error("架空の停止"); };
  const id = await f.draft(clientA, day, "bullets");
  await f.until(() => row(id), job => job.attempts >= 5);
  breaks = 1;
  f.upstream.entriesRead = undefined;
  assert.equal((await f.settled(clientA, day, id)).state, "completed");
});

test("every way of writing counts the same time, also of entries without a description and of very long ones", { timeout: hang }, async t => {
  const inputs = [], prompts = [], finished = [];
  const { f, first } = await world(t, {}, {
    generate(input) { inputs.push(input); return "本文"; },
    prompt(context) { prompts.push(context); return context.instructions; }, finish(context, text) { finished.push(context); return text; } });
  const entry = (n, start, end, extra = {}) => ({ id: "00000000-0000-4000-8000-00000000095" + n, project_id: projectA, type: "work", billable: true, start, end, description: null, ...extra });
  f.upstream.entries = [
    entry(1, at(day, "09:00"), at(day, "10:00"), { description: "説明のある記録" }), entry(2, at(day, "10:00"), at(day, "10:30")),
    // Began eleven days earlier and reaches one hour into the day.
    entry(3, at(date("04"), "00:00"), at(day, "01:00")),
    // Near misses: over before the day, not billable, still running.
    entry(4, at(date("04"), "00:00"), at(date(14), "23:00")), entry(5, at(date("04"), "00:00"), at(day, "05:00"), { billable: false }), entry(6, at(date("04"), "00:00"), null),
  ];
  await first.materials(more("a", at(day, "10:00")));
  await write(f, first, clientA, day);
  const bullets = await f.draft(clientA, day, "bullets");
  await f.settled(clientA, day, bullets);
  const expected = [{ id: projectA, name: "Example project A", seconds: 9000, days: [{ date: day, seconds: 9000 }] }];
  assert.deepEqual(inputs.map(input => [input.projects, input.materials.map(row => row.text)]), [[expected, ["説明のある記録"]]]);
  assert.deepEqual(prompts.at(-1).projects, expected);
  assert.deepEqual(finished.at(-1).projects, expected);
  // The long one counts for the month in full, on each of its days.
  await f.settled(clientA, month, await f.draft(clientA, month, "bullets"));
  const [{ seconds, days }] = inputs.at(-1).projects;
  assert.equal(seconds, (11 * 24 + 1) * 3600 + (10 * 24 + 23) * 3600 + 5400);
  assert.equal(days.find(row => row.date === date("06")).seconds, 2 * 86400);

  // A correction of the long one changes what an open draft says about the day.
  const standing = async () => { const { registered, ...rest } = await (await f.act(clientA, day, bullets, "/standing")).json(); return rest; };
  assert.deepEqual(await standing(), { routing: "current", time: "current", deleted: 0 });
  f.upstream.entries[2].end = at(day, "02:00");
  assert.deepEqual(await standing(), { routing: "current", time: "changed", deleted: 0 });
});

test("a saved draft tells what has become of its time and materials", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  f.upstream.entries = [entryOn(10)];
  await first.materials(more("a", at(date(10), "10:00")), more("b", at(date(10), "11:00")));
  const { id } = await write(f, first, clientA, date(10));
  const standing = async () => { const { registered, ...rest } = await (await f.act(clientA, date(10), id, "/standing")).json(); return rest; };
  const approve = async moved => (await f.act(clientA, date(10), id, "", { action: "approve", revision: 1, ...(moved && { moved }) })).status;
  const clean = { routing: "current", time: "current", deleted: 0 };
  assert.deepEqual(await standing(), clean);
  const [original] = f.upstream.entries;
  const second = { ...original, id: "00000000-0000-4000-8000-000000000977", description: null };
  for (const entries of [[{ ...original, project_id: projectB }], [{ ...original, end: new Date(Date.parse(original.end) + 60_000).toISOString().replace(".000Z", "Z") }], [], [original, second]]) {
    f.upstream.entries = entries;
    assert.deepEqual(await standing(), { ...clean, time: "changed" });
    assert.equal(await approve(), 409);
  }
  f.upstream.entries = [{ ...original, description: "書き直した説明" }];
  assert.deepEqual(await standing(), clean);
  f.upstream.entriesRead = () => { throw new Error("架空の障害"); };
  assert.deepEqual(await standing(), { ...clean, time: "unavailable" });
  f.upstream.entriesRead = undefined;

  // The owner deletes what it was made from. The month does not repeat its text until the owner has approved it.
  assert.equal((await f.request("/v1/workspaces/delete-materials", "POST", { workspace: "app-a" })).status, 200);
  assert.deepEqual(await standing(), { ...clean, deleted: 2 });
  await first.materials(more("c", at(date(12), "10:00")));
  const sources = async () => (await write(f, first, clientA, month)).generation.sources.reports;
  assert.equal(await sources(), 0);
  f.upstream.entries = [original, second];
  assert.equal(await approve(), 409);
  assert.equal(await approve(true), 204);
  assert.equal(await sources(), 1);
});

test("a revision is compared with the time it was brought in line with", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  const entry = (n, project, start, end) => ({ id: "00000000-0000-4000-8000-00000000096" + n, project_id: project, type: "work", billable: true, start: at(date(10), start), end: at(date(10), end), description: n === 1 ? "説明" : null });
  f.upstream.entries = [entry(1, projectA, "09:00", "10:00")];
  await first.materials(more("a", at(date(10), "10:00")));
  const { id } = await write(f, first, clientA, date(10));
  const get = async () => (await f.act(clientA, date(10), id, "/standing")).json();
  const save = async (revision, body, time, approved = false) => { const response = await f.act(clientA, date(10), id, "", { action: "save", revision, approved, body, ...(time && { time }) }); return response.status === 409 ? [409, await response.text()] : [response.status]; };
  const approve = async revision => (await f.act(clientA, date(10), id, "", { action: "approve", revision })).status;
  const changed = JSON.stringify({ code: "timeChanged" });
  // One is longer now, one is new.
  f.upstream.entries = [entry(1, projectA, "09:00", "11:00"), entry(2, projectA, "13:00", "14:00")];
  const { time, registered } = await get();
  assert.equal(time, "changed");
  assert.deepEqual(registered, { hours: [{ projectId: projectA, date: date(10), seconds: 3 * 3600 }], entries: f.upstream.entries.map(row => row.id) });
  for (const wrong of [{ ...registered, hours: [{ ...registered.hours[0], seconds: 1 }] }, { ...registered, hours: [] }, { ...registered, entries: [f.upstream.entries[0].id] }]) assert.deepEqual(await save(1, "合わせた本文", wrong), [409, changed]);
  for (const malformed of [{}, { ...registered, more: 1 }, { ...registered, entries: [1] }, { ...registered, hours: [{ ...registered.hours[0], seconds: 0 }] }]) assert.equal((await save(1, "合わせた本文", malformed))[0], 400);
  assert.equal((await f.act(clientA, date(10), id, "")).status, 200);
  assert.deepEqual(await save(1, "合わせた本文", registered), [204]);
  assert.equal((await get()).time, "current");
  // Words alone do not change what it was compared with.
  assert.deepEqual(await save(2, "言い回しを直した本文"), [204]);
  assert.equal((await get()).time, "current");
  assert.equal(await approve(3), 204);
  // The month reads it, and it is as strict about the next change as about the first one.
  assert.equal((await write(f, first, clientA, month)).generation.sources.reports, 1);
  f.upstream.entries = [entry(1, projectA, "09:00", "11:00"), entry(2, projectA, "13:00", "15:00")];
  assert.equal((await get()).time, "changed");
  assert.deepEqual(await save(3, "言い回しを直した本文", registered, true), [409, changed]);
  // The same words can be brought in line too. That is a revision of its own to approve.
  assert.deepEqual(await save(3, "言い回しを直した本文", (await get()).registered, true), [204]);
  assert.equal(await approve(4), 204);
  // What had been described went to another company. No time makes that right.
  f.upstream.entries = [entry(1, projectB, "09:00", "11:00"), entry(2, projectA, "13:00", "15:00")];
  assert.deepEqual(await save(4, "B社へ移った後の本文", (await get()).registered, true), [204]);
  assert.equal((await get()).time, "changed");
  assert.equal(await approve(5), 409);
  // Gone is not another company.
  f.upstream.entries = [entry(2, projectA, "13:00", "15:00")];
  assert.equal((await get()).time, "current");
  f.upstream.entriesRead = () => { throw new Error("架空の障害"); };
  assert.deepEqual(await save(5, "読めない間の本文", registered), [503]);
});

test("a source that does not answer holds the locks up to the limit and no longer", { timeout: hang }, async t => {
  assert.equal(readLimitMs, 5000);
  const { f, first } = await world(t, { timing: { tickMs: 3_600_000, readLimitMs: 100 } });
  await first.materials(more("a", at(day, "10:00")));
  const id = await f.draft(clientA, day);
  const silent = Promise.withResolvers();
  t.after(() => silent.resolve());
  const asked = new Promise(resolve => { f.upstream.entriesRead = async () => { resolve(); await silent.promise; }; });
  const claiming = first.claim();
  await asked;
  // The source stays silent to the end, so only the limit can let the two of them go on.
  await f.assign("mover", projectB);
  assert.equal(await claiming, null);
  const { rows: [job] } = await f.pool.query("SELECT state,reason FROM report_jobs WHERE id=$1", [id]);
  assert.deepEqual(job, { state: "pending", reason: "sourceUnavailable" });
  assert.equal((await f.pool.query("SELECT 1 FROM report_runs")).rowCount, 0);
  f.upstream.entriesRead = undefined;
  await f.pool.query("UPDATE report_jobs SET next_attempt_at=clock_timestamp()");
  assert.ok(await first.claim());
});

test("the prompt of the extension never sees a daily report whose entry has moved", { timeout: hang }, async t => {
  const { f, first, seen } = await world(t);
  f.upstream.entries = [entryOn(10)];
  await first.materials(more("a", at(day, "10:00")));
  assert.ok((await write(f, first, clientA, date(10))).original.body.includes(mark));
  await f.draft(clientA, month);
  assert.equal(await first.result(await first.claim(), { text: report("要約") }), 204);
  const db = await holder(t, f);
  const { scope } = await (await f.request("/v1/projects")).json();
  await db.query("BEGIN");
  await lockCandidates(db, scopeKey({ ...scope, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT }));
  seen.prompts.length = 0;
  const claiming = first.claim();
  await f.until(() => waiting(f), Boolean);
  f.upstream.entries = [entryOn(10, { project_id: projectB })];
  await db.query("COMMIT");
  const run = await claiming;
  assert.ok(run && !run.prompt.includes(mark));
  assert.ok(seen.prompts.every(text => !text.includes(mark)));
});

test("the list names a workspace only while one of its days is the client's", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  await first.materials(more("a", at(day, "10:00")), material("m", "移る作業", { workspace: "mover", at: at(day, "11:00") }), material("u", "未定", { workspace: "someday", at: at(day, "12:00") }));
  const { id } = await write(f, first, clientA, day);
  const names = async () => { const { workspaces, unused } = (await f.job(clientA, day, id)).generation.sources; return [workspaces, unused.map(row => [row.workspace, row.reason, row.count])]; };
  assert.deepEqual(await names(), [["app-a", "mover"], [["someday", "unassigned", 1]]]);
  // The project was the client's before that day and is not on it.
  await f.membership(moving, { "2020-01-01": clientA, [day]: clientB, [date(16)]: clientA });
  await f.assign("someday", moving);
  assert.deepEqual(await names(), [["app-a"], []]);
  const evidence = await (await f.act(clientA, day, id, "/materials")).json();
  assert.deepEqual([evidence.hidden, evidence.materials.map(row => row.workspace)], [1, ["app-a"]]);
});

test("an extension can ask whether a draft is still about its client", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  const key = async (period, id) => [(await f.pool.query("SELECT scope FROM report_jobs WHERE id=$1", [id])).rows[0].scope, clientA, extensionId, period];
  async function state(period, id) {
    return reportBasisState(f.pool, await key(period, id), id);
  }
  await first.materials(material("a", "A社の作業"), material("m", "移る作業", { workspace: "mover", at: at(date(10), "11:00") }));
  const daily = await write(f, first, clientA, date(10));
  const monthly = await write(f, first, clientA, month);
  assert.equal(monthly.generation.sources.reports, 1);
  assert.deepEqual([await state(date(10), daily.id), await state(month, monthly.id)], ["current", "current"]);
  // Another project of the same company is still the same company. Gone is not the same as moved.
  await f.assign("mover", projectA);
  await f.pool.query("DELETE FROM report_materials WHERE id=$1", [hash("m")]);
  await f.request("/v1/workspaces/delete-materials", "POST", { workspace: "app-a" });
  assert.deepEqual([await state(date(10), daily.id), await state(month, monthly.id)], ["current", "current"]);
  for (const [change, undo] of [[() => f.assign("mover", projectB), () => f.assign("mover", moving)], [() => f.assign("mover", moving, true), () => f.assign("mover", moving)],
    [() => f.membership(moving, { "2020-01-01": clientB }), () => f.membership(moving, { "2020-01-01": clientA })]]) {
    await change();
    assert.deepEqual([await state(date(10), daily.id), await state(month, monthly.id)], ["changed", "changed"]);
    await undo();
    assert.deepEqual([await state(date(10), daily.id), await state(month, monthly.id)], ["current", "current"]);
  }
  await f.pool.query("UPDATE report_jobs SET basis=NULL WHERE id=$1", [daily.id]);
  assert.equal(await state(date(10), daily.id), "unknown");
  await assert.rejects(state(date(10), crypto.randomUUID()));
});

test("asking while holding the period neither waits nor blocks saving, starting and assigning", { timeout: hang }, async t => {
  const now = new Date(at(date(16), "06:00"));
  const { f, first } = await world(t, { now, timing: { tickMs: 10 } });
  await first.materials(material("a", "A社の作業"), material("m", "移る作業", { workspace: "mover", at: at(date(10), "11:00") }));
  const draft = await write(f, first, clientA, date(10));
  const { rows: [{ scope }] } = await f.pool.query("SELECT scope FROM report_jobs WHERE id=$1", [draft.id]);
  const key = period => [scope, clientA, extensionId, period];
  const hold = (db, period) => db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(key(period))]);
  // Deadlocks are reported after a second. Any of them fails one of these requests.
  await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01'");
  await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
  const asked = async () => {
    const db = await f.pool.connect();
    try {
      for (let n = 0; n < 40; n++) {
        await db.query("BEGIN");
        await hold(db, n % 2 ? date(10) : day);
        // It would fail instead of waiting for anyone.
        await db.query("SET LOCAL lock_timeout='1ms'");
        assert.match(await reportBasisState(db, key(date(10)), draft.id), /^(current|changed)$/);
        const { rows } = await db.query("SELECT mode FROM pg_locks WHERE pid=pg_backend_pid() AND (locktype='advisory' OR locktype='tuple' OR mode LIKE 'Row%')");
        assert.equal(rows.length, 1, "only the lock of the caller");
        await delay(5);
        await db.query("COMMIT");
      }
    } finally { db.release(); }
  };
  const moved = async () => { for (let n = 0; n < 15; n++) await f.assign("mover", n % 2 ? moving : projectB); };
  const saved = async () => { for (let n = 0; n < 4; n++) assert.match((await write(f, first, clientA, date(n % 2 ? 10 : 15))).state, /^(completed|failed)$/); };
  const started = async () => { for (let n = 0; n < 10; n++) {
    await f.pool.query("UPDATE report_jobs SET planned_at=NULL WHERE state NOT IN ('planned','skipped')");
    await f.pool.query("UPDATE report_materials SET received_at=public.report_clock()-interval '11 minutes'");
    await delay(30);
  } };
  await Promise.all([asked(), asked(), moved(), saved(), started()]);
  // A connection adds what it has counted when it ends.
  const others = "FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()";
  const { rows: pids } = await f.pool.query(`SELECT pid,pg_terminate_backend(pid) ${others}`);
  await f.until(async () => (await f.pool.query(`SELECT 1 ${others} AND pid=ANY($1)`, [pids.map(row => row.pid)])).rowCount, count => count === 0);
  const { rows: [{ deadlocks }] } = await f.pool.query("SELECT deadlocks::int FROM pg_stat_database WHERE datname=current_database()");
  assert.equal(deadlocks, 0);
});

test("reports without a record of their sources stay readable but teach nothing", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  await first.materials(material("a", "A社の作業", { at: at(date(10), "10:00") }));
  const old = await write(f, first, clientA, date(10));
  assert.equal((await f.act(clientA, date(10), old.id, "", { action: "save", revision: 1, approved: false, body: "根拠のない " + mark })).status, 204);
  await f.pool.query("UPDATE report_jobs SET basis=NULL WHERE id=$1", [old.id]);
  assert.equal((await f.act(clientA, date(10), old.id, "", { action: "approve", revision: 2 })).status, 204);
  assert.equal((await f.act(clientA, date(10), old.id, "/2/markdown")).status, 200);
  await f.draft(clientA, month);
  const summary = await first.claim();
  assert.ok(summary.prompt.includes(date(10) + " の記録") && summary.prompt.includes("A社の作業") && !summary.prompt.includes(mark));
  assert.equal(await first.result(summary, { text: report("要約") }), 204);
  const final = await first.claim();
  assert.ok(!final.prompt.includes(mark) && final.prompt.includes("要約"));
});

test("a day with nothing but a described time entry is summarized before the month", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  const entry = { id: "00000000-0000-4000-8000-000000000901", project_id: moving, type: "work", billable: true, start: at(day, "10:00"), end: at(day, "11:00"), description: mark + " の説明" };
  f.upstream.entries = [entry];
  const id = await f.draft(clientA, month);
  const summary = await first.claim();
  assert.ok(summary.prompt.includes(`${day} の記録`) && summary.prompt.includes(mark));
  assert.equal(await first.result(summary, { text: report("要約 " + mark) }), 204);
  const final = await first.claim();
  assert.ok(final.prompt.includes("要約 " + mark) && !final.prompt.includes("の説明"));
  const { rows: [{ basis }] } = await f.pool.query("SELECT basis FROM report_runs WHERE state='running'");
  assert.deepEqual([basis.records, basis.months, basis.projects[moving], basis.setting > 0], [[["w:" + entry.id, moving, [day]], ["r:" + entry.id, moving, [day]]], [month], 1, true]);
  // The entry was given to another project where it is kept. Its words go with it.
  entry.project_id = projectB;
  assert.equal(await first.result(final, { text: echo(final.prompt) }), 204);
  await f.until(async () => (await f.pool.query("SELECT reason FROM report_jobs WHERE id=$1", [id])).rows[0].reason, reason => reason === "changed");
  assert.equal(await first.claim(), null);
  assert.equal((await f.job(clientA, month, id)).generation.reason, "noMaterials");
});

test("the evidence is read by the page and counts what moved", { timeout: hang }, async t => {
  const { f, first } = await world(t);
  const minute = n => `${10 + Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
  for (const part of [0, 1]) await first.materials(...Array.from({ length: 60 }, (_, i) => i + part * 60).map(n =>
    material("n" + n, "作業" + n, { workspace: n % 4 ? "app-a" : "mover", at: at(day, minute(119 - n)) })));
  const { id } = await write(f, first, clientA, day);
  const pages = async () => {
    const rows = [], totals = [];
    let version;
    for (const offset of [0, 50, 100]) {
      const page = await (await f.act(clientA, day, id, `/materials?offset=${offset}`)).json();
      rows.push(...page.materials);
      version ??= page.version;
      assert.equal(page.version, version);
      totals.push([page.materials.length, page.total, page.hidden]);
    }
    return { rows, totals, version };
  };
  const all = await pages();
  assert.deepEqual(all.totals, [[50, 120, 0], [50, 120, 0], [20, 120, 0]]);
  assert.deepEqual(all.rows.map(row => row.text), Array.from({ length: 120 }, (_, n) => "作業" + (119 - n)));
  const unchanged = await pages();
  assert.equal(unchanged.version, all.version);
  // Deleting leaves the places but not the texts, which another page has to notice as well.
  await f.pool.query("UPDATE report_materials SET text=NULL WHERE id=$1", [hash("n1")]);
  const deleted = await pages();
  assert.notEqual(deleted.version, all.version);
  assert.equal(deleted.rows.filter(row => row.text === null).length, 1);
  await f.assign("mover", projectB);
  const rest = await pages();
  assert.notEqual(all.version, rest.version);
  assert.deepEqual(rest.totals, [[50, 90, 30], [40, 90, 30], [0, 90, 30]]);
  assert.ok(rest.rows.every(row => row.workspace === "app-a"));
  assert.deepEqual((await f.job(clientA, day, id)).generation.sources.workspaces, ["app-a"]);
});

test("automatic drafts turned off while one is about to start do not start", { timeout: hang }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const { f, first } = await world(t, { now, timing: { tickMs: 15 } });
  const { scope } = await (await f.request("/v1/projects")).json();
  const owner = { ...scope, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT };
  const count = async () => (await f.pool.query("SELECT 1 FROM report_jobs WHERE started_at IS NOT NULL")).rowCount;
  const waits = async () => (await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%'")).rowCount;
  const turn = async () => { await f.pool.query("UPDATE report_jobs SET next_attempt_at=(SELECT report_clock()) WHERE state='planned'"); await f.worked(); };
  await first.claim();
  await first.materials(material("a", "A社の作業"));
  const db = await holder(t, f);
  await db.query("BEGIN");
  await lockCandidates(db, scopeKey(owner));
  await f.pool.query("UPDATE report_materials SET received_at=public.report_clock()-interval '11 minutes'");
  await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01'");
  await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
  // The server has chosen the day and waits for the owner's lock, which the change holds.
  await f.until(waits, n => n > 0);
  await db.query(`INSERT INTO report_automation (scope,client_id,extension_id,enabled,version) SELECT scope,client_id,extension_id,false,1 FROM client_extensions WHERE enabled`);
  await db.query("COMMIT");
  await turn();
  assert.equal(await count(), 0);

  // The other way round, the change waits for the draft that is being started, and nothing starts after its answer.
  const key = [(await f.pool.query("SELECT scope FROM client_extensions LIMIT 1")).rows[0].scope, clientA, extensionId, day];
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(key)]);
  await f.pool.query("UPDATE report_automation SET enabled=true,enabled_at='2020-01-01'");
  await f.until(waits, n => n > 0);
  let answered = false;
  const off = f.request(`/v1/report-settings/${clientA}/${extensionId}/automatic`, "PUT", { enabled: false, version: 1 }).then(response => { answered = true; return response.status; });
  await f.until(async () => answered || await waits() > 1, Boolean);
  assert.equal(answered, false);
  await db.query("COMMIT");
  assert.equal(await off, 204);
  const settled = await count();
  await turn();
  assert.equal(await count(), settled);
});
