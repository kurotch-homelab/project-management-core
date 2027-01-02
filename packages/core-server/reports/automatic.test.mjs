import assert from "node:assert/strict";
import test from "node:test";
import { hang } from "../test/databases.mjs";
import { startDueReports } from "./automatic.ts";
import { at, clientA, clientB, day, extensionId, generationFixture, material, month, projectA, projectB, report } from "../test/generation-fixture.mjs";

const settle = pool => pool.query("UPDATE report_materials SET received_at=public.report_clock()-interval '11 minutes'");

/** Gives every waiting period its turn, and waits until the servers have been through all of them. */
async function looked(f) {
  await f.pool.query("UPDATE report_jobs SET next_attempt_at=(SELECT report_clock()) WHERE state='planned'");
  await f.worked();
}

/** As if everything had been turned on at that time. */
async function turnedOn(pool, time = "2020-01-01T00:00:00Z") {
  await pool.query("UPDATE client_extensions SET enabled_at=$1", [time]);
  await pool.query("UPDATE report_automation SET enabled_at=$1 WHERE enabled_at IS NOT NULL", [time]);
  await pool.query("UPDATE report_generators SET first_at=$1", [time]);
}

test("finished days and months start once, and never over the owner's own draft", { timeout: hang }, async t => {
  const now = new Date(at(month + "-16", "04:59"));
  const f = await generationFixture(t, { now, timing: { tickMs: 15 } });
  const started = async () => (await f.pool.query("SELECT client_id,period,origin,method,state FROM report_jobs WHERE state NOT IN ('planned','skipped') ORDER BY created_at,period")).rows;
  const pause = () => looked(f);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  assert.equal(await pc.claim(), null);
  const days = [5, 8, 9, 15].map(n => `${month}-${String(n).padStart(2, "0")}`);
  await pc.materials(...days.map((date, i) => material("r" + i, "作業" + i, { at: at(date, "23:59") })));
  await settle(f.pool);
  // Only now, so that all periods are planned at one moment and none of them was looked at before it was ready.
  await turnedOn(f.pool);
  await pause();
  // Before five the day before yesterday is the latest. Seven days back from it is the 8th.
  assert.deepEqual((await started()).map(row => row.period), [days[1], days[2]]);
  await f.clock(new Date(at(month + "-16", "05:00")));
  await f.until(started, rows => rows.length === 3);
  assert.deepEqual((await started())[2], { client_id: clientA, period: day, origin: "auto", method: "ai", state: "pending" });
  f.restart({ tickMs: 15 });
  await f.login();
  await pause();
  assert.equal((await started()).length, 3);

  for (const period of [days[1], days[2], day]) {
    const run = await f.until(() => pc.claim(), Boolean);
    assert.ok(run.prompt.includes(period + " の日報"));
    if (period !== day) assert.equal(await pc.result(run, { text: report(period + " の本文") }), 204);
    else {
      // The owner writes one while the automatic one is still on its way. The late text gives way.
      f.upstream.entries = [{ id: "00000000-0000-4000-8000-000000000901", project_id: projectA, type: "work", billable: true,
        start: at(day, "10:00"), end: at(day, "11:00"), description: "本人の下書き" }];
      const own = await f.draft(clientA, day, "bullets");
      await f.settled(clientA, day, own);
      assert.equal((await f.act(clientA, day, own, "", { action: "save", revision: 1, approved: false, body: "本人の修正" })).status, 204);
      assert.equal(await pc.result(run, { text: report("自動の本文") }), 204);
      await f.until(() => f.jobs(clientA, day), jobs => jobs.some(job => job.generation?.reason === "superseded"));
      const review = await (await f.act(clientA, day, own, "")).json();
      assert.deepEqual([review.current, review.revisions.at(-1).body], [true, "本人の修正"]);
    }
  }
  await f.until(started, rows => rows.every(row => row.state !== "pending"));

  // The month waits for five o'clock on the first, and for its own automatic days.
  const next = new Date(Date.parse(month + "-28T00:00:00Z") + 5 * 86400_000).toISOString().slice(0, 7);
  const lastDay = new Date(Date.parse(next + "-01T00:00:00Z") - 86400_000).toISOString().slice(0, 10);
  await pc.materials(material("last", "月末の作業", { at: at(lastDay, "12:00") }));
  await f.clock(new Date(at(next + "-01", "04:59")));
  await settle(f.pool);
  await pause();
  assert.equal((await started()).length, 4);
  await f.clock(new Date(at(next + "-01", "05:00")));
  await f.until(started, rows => rows.length === 6);
  assert.deepEqual((await started()).slice(4).map(row => row.period).sort(), [month, lastDay]);
  const daily = await f.until(() => pc.claim(), Boolean);
  assert.ok(daily.prompt.includes(lastDay + " の日報"));
  const other = await f.device("別のPC");
  assert.equal(await other.claim(), null);
  assert.equal(await pc.result(daily, { text: report("月末の日報") }), 204);
  const summary = await f.until(() => other.claim(), Boolean);
  // The 5th was too old for a daily report of its own, so the month summarizes it first.
  assert.ok(summary.prompt.includes(days[0] + " の記録"));
  assert.equal(await other.result(summary, { text: report("5日の要約") }), 204);
  const final = await f.until(() => other.claim(), Boolean);
  for (const part of ["5日の要約", days[1] + " の本文", "本人の修正", "月末の日報"]) assert.ok(final.prompt.includes(part), part);
});

test("automatic drafts need settled materials, and stay off where the owner turned them off", { timeout: hang }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const f = await generationFixture(t, { now, timing: { tickMs: 15 } });
  const count = async () => (await f.pool.query("SELECT 1 FROM report_jobs WHERE state NOT IN ('planned','skipped')")).rowCount;
  const settings = `/v1/report-settings/${clientA}/${extensionId}`;
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: false, version: 0 })).status, 204);
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: true, version: 0 })).status, 409);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "作業"));
  assert.equal(await pc.claim(), null);
  await turnedOn(f.pool);
  await settle(f.pool);
  await looked(f);
  assert.equal(await count(), 0);
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: true, version: 1 })).status, 204);
  // Turned on again just now: what ended while it was off stays with the owner.
  await looked(f);
  assert.equal(await count(), 0);
  await pc.materials(material("r2", "まだ届いている途中"));
  await turnedOn(f.pool);
  await looked(f);
  assert.equal(await count(), 0);
  await settle(f.pool);
  await f.until(count, n => n === 1);
  assert.deepEqual(await f.jobs(clientB, day), []);
  // A failed automatic draft is not started again.
  const [job] = await f.jobs(clientA, day);
  assert.equal((await f.act(clientA, day, job.id, "/generation", { action: "cancel" })).status, 204);
  await looked(f);
  assert.equal(await count(), 1);
});

test("the first day starts nothing from before, and no day starts more than the limit", { timeout: hang }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const f = await generationFixture(t, { now, timing: { tickMs: 15 }, env: { REPORT_AUTOMATIC_DAILY_LIMIT: "2" } });
  // A second server counts with the first.
  f.restart({ tickMs: 15 });
  await f.login();
  const periods = async () => (await f.pool.query("SELECT period FROM report_jobs WHERE state NOT IN ('planned','skipped') ORDER BY period")).rows.map(row => row.period);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  const date = n => `${month}-${n}`;
  await pc.materials(...[10, 11, 12, 13, 14, 15].map(n => material("r" + n, "作業" + n, { at: at(date(n), "12:00") })));
  await settle(f.pool);
  await f.pool.query("UPDATE client_extensions SET enabled_at=$1", [at(date(10), "12:00")]);
  await looked(f);
  assert.deepEqual(await periods(), [], "no device can write yet");
  await pc.claim();
  await looked(f);
  assert.deepEqual(await periods(), [], "the device came after all of these days");
  // The later of the two decides. The day on which it happened is not over yet, so it counts.
  await f.pool.query("UPDATE report_generators SET first_at=$1", [at(date(13), "12:00")]);
  await f.until(periods, rows => rows.length === 2);
  await looked(f);
  // Two servers start them at once, so at the limit it can be any two of the three.
  const early = await periods();
  assert.ok(early.length === 2 && early.every(period => [date(13), date(14), date(15)].includes(period)), String(early));
  // The owner is not limited.
  await f.draft(clientA, date(10));
  await f.clock(new Date(at(date(17), "00:00")));
  await f.until(periods, rows => rows.length === 4);
  assert.deepEqual(await periods(), [date(10), date(13), date(14), date(15)]);

  // The month before the first day is the owner's as well.
  const next = new Date(Date.parse(month + "-28T00:00:00Z") + 5 * 86400_000).toISOString().slice(0, 7);
  await f.pool.query("UPDATE report_generators SET first_at=$1", [at(next + "-01", "00:00")]);
  await f.clock(new Date(at(next + "-01", "05:00")));
  await looked(f);
  assert.equal((await periods()).length, 4);
  await f.pool.query("UPDATE report_generators SET first_at=$1", [new Date(Date.parse(at(next + "-01", "00:00")) - 1000)]);
  await f.until(periods, rows => rows.includes(month));
});

test("a period that cannot be started waits behind the others and says why", { timeout: hang }, async t => {
  const now = new Date(at(month + "-16", "06:00"));
  const timing = { tickMs: 15, retryMs: 300 };
  let broken = true;
  const f = await generationFixture(t, { now, timing: { tickMs: 3_600_000 }, reports: { months: (_, client) => { if (broken && client === clientA) throw new Error("架空の障害"); return [month]; } } , enable: false });
  broken = false;
  for (const client of [clientA, clientB]) await f.toggle(client, true);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await f.assign("app-b", projectB);
  await pc.materials(...[9, 10, 11, 12, 13, 14, 15].map(n => material("a" + n, "作業" + n, { at: at(`${month}-${String(n).padStart(2, "0")}`, "12:00") })),
    material("b", "B社の作業", { workspace: "app-b" }));
  await pc.claim();
  await turnedOn(f.pool);
  await settle(f.pool);
  broken = true;
  f.restart(timing);
  await f.login();
  const started = async () => (await f.pool.query("SELECT client_id FROM report_jobs WHERE state NOT IN ('planned','skipped')")).rows.map(row => row.client_id);
  await f.until(started, rows => rows.length > 0);
  await f.until(async () => (await f.pool.query("SELECT 1 FROM report_jobs WHERE state='planned' AND client_id=$1 AND attempts>1", [clientA])).rowCount, count => count === 7);
  assert.deepEqual(await started(), [clientB]);
  const problem = async () => (await (await f.request(`/v1/report-settings/${clientA}/${extensionId}`)).json()).automatic.problem;
  broken = false;
  assert.equal(await problem(), "extensionFailed");
  await f.until(started, rows => rows.length === 8);
  assert.equal(await problem(), undefined);
});

test("due periods follow five o'clock in Japan across months, years and a leap day", { timeout: hang }, async t => {
  const { pool } = await generationFixture(t, { enable: false });
  const due = async at => (await pool.query("SELECT period FROM report_periods($1,'Asia/Tokyo') ORDER BY length(period) DESC,period", [at])).rows.map(row => row.period);
  assert.deepEqual(await due("2025-12-31T19:59:59Z"), ["2025-12-24", "2025-12-25", "2025-12-26", "2025-12-27", "2025-12-28", "2025-12-29", "2025-12-30"]);
  assert.deepEqual(await due("2025-12-31T20:00:00Z"), ["2025-12-25", "2025-12-26", "2025-12-27", "2025-12-28", "2025-12-29", "2025-12-30", "2025-12-31", "2025-12"]);
  assert.ok((await due("2026-01-07T19:59:59Z")).includes("2025-12"));
  assert.ok(!(await due("2026-01-07T20:00:00Z")).includes("2025-12"));
  assert.deepEqual((await due("2024-02-29T20:00:00Z")).slice(-2), ["2024-02-29", "2024-02"]);
  const { rows } = await pool.query("SELECT first,until FROM report_periods('2024-03-02T00:00:00Z','Asia/Tokyo') WHERE period='2024-02'");
  assert.deepEqual(rows[0], { first: new Date("2024-01-31T15:00:00Z"), until: new Date("2024-02-29T15:00:00Z") });
});

/** One period that is ready to start. Nothing runs until the test restarts the server. */
async function ready(t, reports) {
  const f = await generationFixture(t, { now: new Date(at(month + "-16", "06:00")), timing: { tickMs: 3_600_000 } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "作業"));
  await pc.claim();
  await turnedOn(f.pool);
  await settle(f.pool);
  Object.assign(f.offered, reports);
  const row = async () => (await f.pool.query(`SELECT state,attempts,faults,halted,reason,worker,round(extract(epoch FROM next_attempt_at-report_clock()))::int AS wait
    FROM report_jobs WHERE client_id=$1 AND period=$2`, [clientA, day])).rows[0];
  return { f, row };
}

test("two servers give a period one try, and it waits as long as one failure asks for", { timeout: hang }, async t => {
  let calls = 0;
  const { f, row } = await ready(t, { months: (_, client) => { if (client !== clientA) return []; calls++; throw new Error("架空の障害"); } });
  for (let n = 0; n < 2; n++) f.restart({ tickMs: 10, retryMs: 10_000 });
  await f.until(row, job => job?.attempts === 1 && !job.worker);
  await f.worked();
  const job = await row();
  assert.deepEqual([calls, job.attempts, job.faults, job.halted, job.reason], [1, 1, { extension: 1 }, [], "extensionFailed"]);
  assert.ok(job.wait > 5 && job.wait <= 10, String(job.wait));
});

test("an extension that grants nonsense is asked once for each of its versions", { timeout: hang }, async t => {
  let calls = 0, months = ["いつか"];
  const { f, row } = await ready(t, { version: "1", months: (_, client) => { if (client !== clientA) return []; calls++; return months; } });
  for (let n = 0; n < 2; n++) f.restart({ tickMs: 10, retryMs: 10 });
  await f.until(row, job => job?.halted.length === 1);
  // However often its turn comes.
  await looked(f);
  assert.equal(calls, 1);
  f.offered.version = "2";
  months = [month];
  f.restart({ tickMs: 10, retryMs: 10 });
  await f.until(row, job => job.state === "pending");
  assert.deepEqual((await row()).halted, []);
});

test("while the catalog is away it is asked once and then not before its turn", { timeout: hang }, async t => {
  const { f, row } = await ready(t, {});
  f.upstream.fail = true;
  for (let n = 0; n < 2; n++) f.restart({ tickMs: 10, retryMs: 10_000 });
  const away = async () => (await f.pool.query("SELECT reason,attempts,round(extract(epoch FROM next_attempt_at-report_clock()))::int AS wait FROM report_outages")).rows[0];
  await f.until(away, Boolean);
  await f.worked();
  const before = f.upstream.reads.length;
  await looked(f);
  assert.equal(f.upstream.reads.length, before);
  const { reason, attempts, wait } = await away();
  assert.deepEqual([reason, attempts, wait > 5 && wait <= 10], ["sourceUnavailable", 1, true]);
  // The period has not been tried, so nothing is held against it.
  assert.deepEqual([(await row()).attempts, (await row()).state], [0, "planned"]);
  f.upstream.fail = false;
  await f.pool.query("UPDATE report_outages SET next_attempt_at=report_clock()");
  await f.until(row, job => job.state === "pending");
});

test("the day of the limit turns at midnight of the database", { timeout: hang }, async t => {
  const f = await generationFixture(t, { now: new Date(at(month + "-16", "23:58")), timing: { tickMs: 3_600_000 }, env: { REPORT_AUTOMATIC_DAILY_LIMIT: "1" } });
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(...[13, 14, 15].map(n => material("r" + n, "作業", { at: at(`${month}-${n}`, "12:00") })));
  await pc.claim();
  await turnedOn(f.pool);
  await settle(f.pool);
  const started = async () => (await f.pool.query("SELECT 1 FROM report_jobs WHERE started_at IS NOT NULL")).rowCount;
  for (let n = 0; n < 2; n++) f.restart({ tickMs: 10 });
  await f.until(started, count => count === 1);
  await looked(f);
  assert.equal(await started(), 1);
  await f.clock(new Date(at(month + "-17", "00:01")));
  await f.until(started, count => count === 2);
  await looked(f);
  assert.equal(await started(), 2);
});

test("a pass ends although what it has put off is due again before it is through", { timeout: hang }, async t => {
  const { f } = await ready(t, {});
  const { pool } = f, options = { waitMs: 0, retryMs: 1 };
  const { scope: project } = await (await f.request("/v1/projects")).json();
  const scope = { ...project, issuer: f.env.OIDC_ISSUER, subject: f.env.OIDC_OWNER_SUBJECT };
  let asked = 0;
  // Nothing is ever ready here, and every wait is over at once.
  const resolve = async () => ({ scope, timeZone: "Asia/Tokyo", clients: [{ id: clientA, name: "A" }, { id: clientB, name: "B" }], projects: [], check() {} });
  const providers = new Map([[extensionId, { reports: { months: () => { asked++; return []; } } }]]);
  await startDueReports(pool, providers, new Map([[extensionId, "1"]]), resolve, options);
  // The one day with materials, for both clients.
  assert.equal(asked, 2);
});
