import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { at, clientA, clientB, day, extensionId, generationFixture, material, month, projectA, report } from "../test/generation-fixture.mjs";

const settle = pool => pool.query("UPDATE report_materials SET received_at=clock_timestamp()-interval '11 minutes'");

test("finished days and months start once, and never over the owner's own draft", { timeout: 90_000 }, async t => {
  const clock = { now: new Date(at(month + "-16", "04:59")) };
  const f = await generationFixture(t, { timing: { now: () => clock.now, tickMs: 15 } });
  const started = async () => (await f.pool.query("SELECT client_id,period,origin,method,state FROM report_jobs ORDER BY created_at,period")).rows;
  // Ten ticks pass between two looks at the calendar.
  const pause = () => delay(600);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  const days = [5, 8, 9, 15].map(n => `${month}-${String(n).padStart(2, "0")}`);
  await pc.materials(...days.map((date, i) => material("r" + i, "作業" + i, { at: at(date, "23:59") })));
  await settle(f.pool);
  await pause();
  // Before five the day before yesterday is the latest. Seven days back from it is the 8th.
  assert.deepEqual((await started()).map(row => row.period), [days[1], days[2]]);
  clock.now = new Date(at(month + "-16", "05:00"));
  await f.until(started, rows => rows.length === 3);
  assert.deepEqual((await started())[2], { client_id: clientA, period: day, origin: "auto", method: "ai", state: "pending" });
  f.restart({ now: () => clock.now, tickMs: 15 });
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
  clock.now = new Date(at(next + "-01", "04:59"));
  await settle(f.pool);
  await pause();
  assert.equal((await started()).length, 4);
  clock.now = new Date(at(next + "-01", "05:00"));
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

test("automatic drafts need settled materials, and stay off where the owner turned them off", { timeout: 60_000 }, async t => {
  const clock = { now: new Date(at(month + "-16", "06:00")) };
  const f = await generationFixture(t, { timing: { now: () => clock.now, tickMs: 15 } });
  const count = async () => (await f.pool.query("SELECT 1 FROM report_jobs")).rowCount;
  const settings = `/v1/report-settings/${clientA}/${extensionId}`;
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: false, version: 0 })).status, 204);
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: true, version: 0 })).status, 409);
  const pc = await f.device("机のPC");
  await f.assign("app-a", projectA);
  await pc.materials(material("r1", "作業"));
  await settle(f.pool);
  await delay(600);
  assert.equal(await count(), 0);
  assert.equal((await f.request(settings + "/automatic", "PUT", { enabled: true, version: 1 })).status, 204);
  await pc.materials(material("r2", "まだ届いている途中"));
  await delay(600);
  assert.equal(await count(), 0);
  await settle(f.pool);
  await f.until(count, n => n === 1);
  assert.deepEqual(await f.jobs(clientB, day), []);
  // A failed automatic draft is not started again.
  const [job] = await f.jobs(clientA, day);
  assert.equal((await f.act(clientA, day, job.id, "/generation", { action: "cancel" })).status, 204);
  await delay(600);
  assert.equal(await count(), 1);
});
