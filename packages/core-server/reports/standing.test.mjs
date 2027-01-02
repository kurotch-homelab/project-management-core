import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Client } from "pg";
import { reportBasisState } from "@project-management/core-server/extensions/host";
import { lockCandidates, scopeKey } from "../sync/scope.ts";
import { at, clientA, clientB, day, extensionId, generationFixture, hash, material, month, projectA, projectB, report } from "../test/generation-fixture.mjs";

// Only the workspace that moves ever carries this. Nothing made for the first company after the move may contain it.
const mark = "印MOVER";
const moving = "00000000-0000-4000-8000-000000000036";
const thisMonth = new Date(Date.parse(month + "-28T00:00:00Z") + 5 * 86400_000).toISOString().slice(0, 7);
const date = n => `${month}-${n}`;

/** A writer that repeats everything it should not. */
const echo = prompt => report(`[[P1]]\n作業のまとめ ${prompt.includes(mark) ? mark : ""}`);

async function world(t, options = {}) {
  const seen = { prompts: [], finished: [] };
  const hooks = {};
  const f = await generationFixture(t, { reports: {
    async prompt(context) { seen.prompts.push(JSON.stringify(context)); await hooks.prompt?.(); return context.instructions; },
    finish(context, text, sections, overview) { seen.finished.push(JSON.stringify([context, text, sections, overview])); hooks.finish?.(); return text; },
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
  for (let n = 0; n < 12; n++) {
    const job = await f.job(client, period, id);
    if (job.state !== "pending") return job;
    const run = await pc.claim();
    if (run) assert.equal(await pc.result(run, { text: echo(run.prompt) }), 204);
    else await delay(10);
  }
  return f.settled(client, period, id);
}

const scenarios = {
  "the materials of a day": { period: day, steps: 0, async seed({ first }) {
    await first.materials(material("a", "A社の作業"), material("m", mark + " の依頼", { workspace: "mover", at: at(day, "11:00") }));
  } },
  "an approved sample": { period: thisMonth + "-02", steps: 0, sample: true, async seed({ f, first }) {
    await first.materials(material("a", "A社の作業", { at: at(thisMonth + "-02", "10:00") }), material("m", mark + " の依頼", { workspace: "mover", at: at(date(14), "11:00") }));
    const sample = await write(f, first, clientA, date(14));
    assert.ok(sample.original.body.includes(mark));
    assert.equal((await f.act(clientA, date(14), sample.id, "", { action: "approve", revision: 1 })).status, 204);
  } },
  "a month with a daily report and summaries": { period: month, steps: 2, async seed({ f, first }) {
    await first.materials(material("d", mark + " の日報になる依頼", { workspace: "mover", at: at(date(10), "11:00") }), material("a", "A社の作業"),
      material("m", mark + " の要約になる依頼", { workspace: "mover", at: at(date(16), "11:00") }));
    assert.ok((await write(f, first, clientA, date(10))).original.body.includes(mark));
  } },
};

const changes = {
  "assigned to the other company": { moves: true, apply: ({ f }) => f.assign("mover", projectB) },
  "left out": { moves: true, apply: ({ f }) => f.assign("mover", moving, true) },
  "membership corrected back in time": { moves: true, async apply({ f }) {
    const { scope } = await (await f.request("/v1/projects")).json();
    assert.equal((await f.request("/v1/projects", "PUT", { scope, projectId: moving, from: "2020-01-02", clientId: clientB, version: 1 })).status, 204);
  } },
  "month no longer granted": { grants: true, async apply({ f }) { f.offered.months = () => [thisMonth]; } },
  "device revoked": { revokes: true, async apply({ first }) { assert.equal((await first.revoke()).status, 204); } },
};

const moments = ["before the claim", "while the claim reads", "while the prompt is written", "after the claim", "after the result arrived", "while the text is finished", "after the draft was saved"];
const tables = ["report_materials", "report_summaries", "report_runs", "report_revisions", "report_originals", "report_automatic_periods", "report_generators", "workspace_assignments", "project_history", "report_jobs"];

for (const [scenario, { period, steps, sample, seed }] of Object.entries(scenarios)) {
  test(`no moment lets the other company in: ${scenario}`, { timeout: 120_000 }, async t => {
    const w = await world(t);
    const { f, seen, hooks, first, second } = w;
    await seed(w);
    for (const table of tables) await f.pool.query(`CREATE TABLE kept_${table} AS SELECT * FROM ${table}`);
    const { months } = f.offered;
    async function restore() {
      for (const name of Object.keys(hooks)) delete hooks[name];
      f.offered.months = months;
      // Servers of earlier cases still look for work.
      for (let n = 0; ; n++) {
        try { await f.pool.query(`TRUNCATE ${tables.join(",")} CASCADE`); break; } catch (error) { if (error.code !== "40P01" || n > 5) throw error; }
      }
      for (const table of tables.toReversed()) await f.pool.query(`INSERT INTO ${table} SELECT * FROM kept_${table}`);
      await f.pool.query("UPDATE sync_devices SET revoked_at=NULL");
    }
    const cases = [["nothing changes", null, null], ...Object.entries(changes).flatMap(([name, change]) => moments.map(moment => [name, change, moment]))];
    for (const [name, change, moment] of cases) await t.test(moment ? `${name}, ${moment}` : name, async () => {
      await restore();
      let changing;
      const apply = () => { changing ??= change.apply(w); return changing; };
      const when = async value => { if (moment === value) await apply(); };
      const id = await f.draft(clientA, period);
      for (let n = 0; n < steps; n++) {
        const run = await first.claim();
        assert.equal(await first.result(run, { text: report(`要約 ${run.prompt.includes(mark) ? mark : ""}`) }), 204);
      }
      await when(moments[0]);
      if (moment === moments[1]) {
        const held = f.holdMembership();
        void held.reached.then(apply).finally(held.release);
      }
      if (moment === moments[2]) hooks.prompt = async () => {
        delete hooks.prompt;
        let done = false;
        void apply().then(() => { done = true; });
        await delay(60);
        // The owner's choices wait for the decision that is being made from them.
        assert.equal(done, !!change.grants);
      };
      if (moment === moments[5]) hooks.finish = () => { delete hooks.finish; void apply(); };
      const revokedEarly = change?.revokes && [0, 1].includes(moments.indexOf(moment));
      const run = revokedEarly ? (await first.send("/v1/device-generation/claim", { ...first.base, providers: ["claude"] }), null) : await first.claim();
      if ([1, 2].includes(moments.indexOf(moment))) await changing;
      await when(moments[3]);
      let saved = false;
      if (run) {
        if (moment === moments[4]) await f.pool.query("UPDATE report_jobs SET worker=gen_random_uuid(),worker_until=clock_timestamp()+interval '1 hour' WHERE id=$1", [id]);
        const status = await first.result(run, { text: echo(run.prompt) });
        assert.ok([204, 401, 409].includes(status));
        if (moment === moments[4]) {
          await apply();
          await f.pool.query("UPDATE report_jobs SET worker=NULL,worker_until=NULL WHERE id=$1", [id]);
          f.restart({ tickMs: 10 });
          await f.login();
        } else if (!change || moments.indexOf(moment) >= 5) {
          const state = await f.until(async () => (await f.pool.query("SELECT state,reason FROM report_jobs WHERE id=$1", [id])).rows[0], row => row.state !== "pending" || row.reason);
          saved = state.state === "completed";
          assert.ok(saved || (change?.grants && moment === moments[5]), JSON.stringify(state));
          await when(moments[6]);
          await changing;
        }
      }
      // From here on everything happens after the change.
      const before = { prompts: seen.prompts.length, finished: seen.finished.length };
      const later = [], responses = [];
      const state = async () => (await f.pool.query("SELECT state FROM report_jobs WHERE id=$1", [id])).rows[0].state;
      for (let n = 0; n < 200 && await state() === "pending"; n++) {
        const pc = change?.revokes ? second : first;
        const next = await pc.claim();
        if (!next) { await delay(10); continue; }
        later.push(next.prompt);
        assert.equal(await pc.result(next, { text: next.prompt.includes("案件は [[P1]] のような") ? echo(next.prompt) : report(`要約 ${next.prompt.includes(mark) ? mark : ""}`) }), 204);
      }
      const { rows: [original] } = await f.pool.query("SELECT body FROM report_originals WHERE job_id=$1", [id]);
      if (!change) {
        assert.ok(original.body.includes(mark), "the writer repeats what it is given");
        return;
      }
      if (change.grants) {
        if (!saved && !sample) { assert.deepEqual([await state(), original], ["denied", undefined]); return; }
        if (!saved) assert.ok(!original.body.includes(mark));
        for (const text of [...later, ...seen.prompts.slice(before.prompts), ...seen.finished.slice(before.finished)]) assert.ok(!text.includes(mark));
        return;
      }
      assert.equal(await state(), "completed");
      if (change.revokes) {
        const { rows: [writer] } = await f.pool.query("SELECT device_id FROM report_runs WHERE job_id=$1 AND final AND state='completed'", [id]);
        assert.equal(writer.device_id, saved ? first.deviceId : second.deviceId);
        return;
      }
      const job = await f.job(clientA, period, id);
      assert.equal(job.moved, saved || undefined);
      assert.equal(original.body.includes(mark), saved);
      const evidence = await (await f.act(clientA, period, id, "/materials")).json();
      assert.equal(evidence.hidden > 0, saved && !sample);
      const review = await (await f.act(clientA, period, id, "")).json();
      assert.equal(review.moved, saved || undefined);
      if (saved) {
        assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1 })).status, 409);
        assert.equal((await f.act(clientA, period, id, "", { action: "approve", revision: 1, moved: true })).status, 204);
        // The draft itself stays as it was. It is the owner's.
        assert.ok(job.original.body.includes(mark) && review.revisions[0].body.includes(mark));
        delete job.original;
        review.revisions = [];
      }
      responses.push(JSON.stringify([job, review, evidence]));
      // Whatever is made next reads neither the record nor the drafts that came from it, even if they were approved.
      for (const next of [period, month, thisMonth + "-03"]) {
        if (next.length === 10) await first.materials(material("next" + next, "次の作業", { at: at(next, "15:00") }));
        else await first.materials(material("more", "A社の別の日の作業", { at: at(date(20), "10:00") }));
        const made = await write(f, first, clientA, next);
        responses.push(JSON.stringify(made));
        assert.equal(made.state, "completed");
      }
      for (const text of [...later, ...responses, ...seen.prompts.slice(before.prompts), ...seen.finished.slice(before.finished)]) assert.ok(!text.includes(mark), text.slice(0, 400));
    });
  });
}

test("an extension can ask whether a draft is still about its client", { timeout: 60_000 }, async t => {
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
  await f.request("/v1/report-materials/delete", "POST", { workspace: "app-a" });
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

test("asking while holding the period neither waits nor blocks saving, starting and assigning", { timeout: 60_000 }, async t => {
  const clock = { now: new Date(at(date(16), "06:00")) };
  const { f, first } = await world(t, { timing: { now: () => clock.now, tickMs: 10 } });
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
        const started = performance.now();
        assert.match(await reportBasisState(db, key(date(10)), draft.id), /^(current|changed)$/);
        assert.ok(performance.now() - started < 1000);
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
    await f.pool.query("DELETE FROM report_automatic_periods");
    await f.pool.query("UPDATE report_materials SET received_at=clock_timestamp()-interval '11 minutes'");
    await delay(30);
  } };
  await Promise.all([asked(), asked(), moved(), saved(), started()]);
  const { rows: [{ deadlocks }] } = await f.pool.query("SELECT deadlocks::int FROM pg_stat_database WHERE datname=current_database()");
  assert.equal(deadlocks, 0);
});

test("reports without a record of their sources stay readable but teach nothing", { timeout: 60_000 }, async t => {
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

test("a day with nothing but a described time entry is summarized before the month", { timeout: 60_000 }, async t => {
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
  assert.deepEqual([basis.records, basis.months, basis.projects[moving], basis.setting > 0], [[[entry.id, moving, [day]]], [month], 1, true]);
  // The entry was given to another project where it is kept. Its words go with it.
  entry.project_id = projectB;
  assert.equal(await first.result(final, { text: echo(final.prompt) }), 204);
  await f.until(async () => (await f.pool.query("SELECT reason FROM report_jobs WHERE id=$1", [id])).rows[0].reason, reason => reason === "changed");
  assert.equal(await first.claim(), null);
  assert.equal((await f.job(clientA, month, id)).generation.reason, "noMaterials");
});

test("the evidence is read by the page and counts what moved", { timeout: 60_000 }, async t => {
  const { f, first } = await world(t);
  const minute = n => `${10 + Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
  for (const part of [0, 1]) await first.materials(...Array.from({ length: 60 }, (_, i) => i + part * 60).map(n =>
    material("n" + n, "作業" + n, { workspace: n % 4 ? "app-a" : "mover", at: at(day, minute(119 - n)) })));
  const { id } = await write(f, first, clientA, day);
  const pages = async () => {
    const rows = [], totals = [];
    for (const offset of [0, 50, 100]) {
      const page = await (await f.act(clientA, day, id, `/materials?offset=${offset}`)).json();
      rows.push(...page.materials);
      totals.push([page.materials.length, page.total, page.hidden]);
    }
    return { rows, totals };
  };
  const all = await pages();
  assert.deepEqual(all.totals, [[50, 120, 0], [50, 120, 0], [20, 120, 0]]);
  assert.deepEqual(all.rows.map(row => row.text), Array.from({ length: 120 }, (_, n) => "作業" + (119 - n)));
  await f.assign("mover", projectB);
  const rest = await pages();
  assert.deepEqual(rest.totals, [[50, 90, 30], [40, 90, 30], [0, 90, 30]]);
  assert.ok(rest.rows.every(row => row.workspace === "app-a"));
  assert.deepEqual((await f.job(clientA, day, id)).generation.sources.workspaces, ["app-a"]);
});

test("automatic drafts turned off while one is about to start do not start", { timeout: 60_000 }, async t => {
  const clock = { now: new Date(at(month + "-16", "06:00")) };
  const { f, first } = await world(t, { timing: { now: () => clock.now, tickMs: 15 } });
  const { scope } = await (await f.request("/v1/projects")).json();
  const owner = { ...scope, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT };
  const count = async () => (await f.pool.query("SELECT 1 FROM report_jobs")).rowCount;
  const waits = async () => (await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%pg_advisory_xact_lock%'")).rowCount;
  await first.claim();
  await first.materials(material("a", "A社の作業"));
  const db = new Client({ connectionString: f.url.href });
  await db.connect();
  const ended = new Promise(resolve => db.once("end", resolve));
  t.after(async () => { void db.end().catch(() => {}); await ended; });
  await db.query("BEGIN");
  await lockCandidates(db, scopeKey(owner));
  await f.pool.query("UPDATE report_materials SET received_at=clock_timestamp()-interval '11 minutes'");
  await f.pool.query("UPDATE client_extensions SET enabled_at='2020-01-01'");
  await f.pool.query("UPDATE report_generators SET first_at='2020-01-01'");
  // The server has chosen the day and waits for the owner's lock, which the change holds.
  await f.until(waits, n => n > 0);
  await db.query(`INSERT INTO report_automation (scope,client_id,extension_id,enabled,version) SELECT scope,client_id,extension_id,false,1 FROM client_extensions WHERE enabled`);
  await db.query("COMMIT");
  await delay(400);
  assert.equal(await count(), 0);

  // The other way round, the change waits for the draft that is being started, and nothing starts after its answer.
  const key = [(await f.pool.query("SELECT scope FROM client_extensions LIMIT 1")).rows[0].scope, clientA, extensionId, day];
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(key)]);
  await f.pool.query("UPDATE report_automation SET enabled=true,enabled_at='2020-01-01'");
  await f.until(waits, n => n > 0);
  let answered = false;
  const off = f.request(`/v1/report-settings/${clientA}/${extensionId}/automatic`, "PUT", { enabled: false, version: 1 }).then(response => { answered = true; return response.status; });
  await delay(150);
  assert.equal(answered, false);
  await db.query("COMMIT");
  assert.equal(await off, 204);
  const settled = await count();
  await delay(300);
  assert.equal(await count(), settled);
});
