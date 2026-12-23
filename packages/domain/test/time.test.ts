import assert from "node:assert/strict";
import test from "node:test";
import contractInput from "../../../spec/v1/examples/contracts/input.json" with { type: "json" };
import summaryInput from "../../../spec/v1/examples/summary/input.json" with { type: "json" };
import boundaries from "../../../spec/v1/examples/summary/instant-boundaries.json" with { type: "json" };
import summaryResponse from "../../../spec/v1/examples/summary/response.json" with { type: "json" };
import { summarizeBillableTime, type TimeContext, type TimeEntry } from "../time/index.ts";

const context = summaryInput.context as TimeContext;

function work(id: string, start: string, end: string | null): TimeEntry {
  return { id, start, end, memberId: context.memberId, projectId: null, kind: "work", billable: true };
}

test("the published summary keeps whole seconds and rounds only for display", () => {
  const periods = summarizeBillableTime(context, summaryInput.entries as TimeEntry[]);
  const display = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 1 });
  const labels = { today: "88.9%", week: "27%", month: "43%" };
  for (const key of ["today", "week", "month"] as const) {
    const expected = summaryResponse.periods[key];
    const actual = periods[key];
    assert.equal(actual.startDate, expected.startDate);
    assert.equal(actual.endDateExclusive, expected.endDateExclusive);
    assert.equal(actual.actualSeconds, expected.actual.seconds);
    assert.equal(actual.baselineSeconds, expected.baselineSeconds);
    assert.equal(actual.utilizationPercent, 100 * expected.actual.seconds / expected.baselineSeconds);
    assert.equal(display.format(actual.utilizationPercent) + "%", labels[key]);
  }
});

test("only the member's explicitly billable work counts, once per record ID", () => {
  // This fixture includes duplicates, a break, non-billable work, another member and a running timer.
  const { billable, ...missingFlag } = work("missing", "2025-12-24T09:00:00+09:00", null);
  const entries = [
    ...contractInput.entries as TimeEntry[],
    missingFlag,
    { ...missingFlag, id: "unknown", billable: null },
  ];
  const periods = summarizeBillableTime(contractInput.context as TimeContext, entries);
  assert.equal(periods.month.actualSeconds, 44 * 3600);
  assert.equal(periods.today.actualSeconds, 3600);
});

test("a week spanning February and March clips intervals at the local boundaries and snapshot", () => {
  const asOf = "2024-03-01T00:00:02+09:00";
  const periods = summarizeBillableTime({ ...context, asOf }, [
    work("previous-week", "2024-02-25T23:00:00+09:00", "2024-02-26T00:00:00+09:00"),
    work("week-boundary", "2024-02-25T23:59:59+09:00", "2024-02-26T00:00:01+09:00"),
    work("month-boundary", "2024-02-29T23:59:59+09:00", "2024-03-01T00:00:01+09:00"),
    work("running", "2024-03-01T00:00:01+09:00", null),
    work("future", asOf, null),
  ]);
  assert.equal(periods.week.startDate, "2024-02-26");
  assert.equal(periods.week.endDateExclusive, "2024-03-04");
  assert.equal(periods.week.actualSeconds, 4);
  assert.equal(periods.week.baselineSeconds, 63 * 3600);
  assert.equal(periods.month.startDate, "2024-03-01");
  assert.equal(periods.month.actualSeconds, 2);
  assert.equal(periods.today.actualSeconds, 2);
});

test("equivalent records count once, while conflicting copies of an ID fail in either order", () => {
  const running = work("same-id", "2025-12-24T09:00:00Z", null);
  const finished = { ...running, end: "2025-12-24T10:00:00Z" };
  const same = { ...finished, start: "2025-12-24T18:00:00+09:00", end: "2025-12-24T19:00:00+09:00" };
  assert.equal(summarizeBillableTime(context, [finished, same]).today.actualSeconds, 3600);
  for (const conflicting of [
    running, { ...finished, start: "2025-12-24T08:00:00Z" }, { ...finished, projectId: "other" },
    { ...finished, billable: false }, { ...finished, kind: "break" as const }, { ...finished, memberId: "other" },
  ]) {
    for (const entries of [[conflicting, finished], [finished, conflicting]]) {
      assert.throws(() => summarizeBillableTime(context, entries), /Conflicting records for the same time entry ID/);
    }
  }
});

test("a rollback across midnight counts only the portions on the selected day, week and month", () => {
  const settings: TimeContext = {
    ...context, timeZone: "America/St_Johns", weekStartsOn: "sunday", asOf: "2009-11-01T04:30:00Z",
  };
  // At 02:31Z, Nov 1 00:01 rolls back to Oct 31 23:01. Nov 1 resumes at 03:30Z.
  for (const [start, end, seconds] of [
    ["02:32:00", "02:33:00", 0],
    ["02:30:00", "02:31:00", 60],
    ["02:30:50", "02:31:10", 10],
    ["03:29:50", "03:30:10", 10],
    ["02:29:58", "03:30:03", 63],
  ] as const) {
    const entry = work("rollback", `2009-11-01T${start}Z`, `2009-11-01T${end}Z`);
    const periods = summarizeBillableTime(settings, [entry]);
    for (const period of Object.values(periods)) {
      assert.equal(period.startDate, "2009-11-01");
      assert.equal(period.actualSeconds, seconds);
    }
  }

  const october = summarizeBillableTime({ ...settings, asOf: "2009-11-01T02:32:30Z" }, [
    work("running", "2009-11-01T02:29:58Z", null),
  ]);
  assert.equal(october.today.startDate, "2009-10-31");
  for (const period of Object.values(october)) {
    assert.equal(period.endDateExclusive, "2009-11-01");
    assert.equal(period.actualSeconds, 92); // Two seconds before midnight and 90 after the rollback.
  }
});

test("February uses its full calendar length, including a leap day", () => {
  for (const [year, days] of [[2024, 29], [2025, 28]]) {
    const asOf = `${year}-02-01T00:00:00+09:00`;
    const { month } = summarizeBillableTime({ ...context, asOf }, []);
    assert.equal(month.endDateExclusive, `${year}-03-01`);
    assert.equal(month.baselineSeconds, days * 9 * 3600);
    assert.equal(month.actualSeconds, 0);
    assert.equal(month.utilizationPercent, 0);
  }
});

test("Sunday-start weeks and daylight-saving changes preserve the 9h daily baseline", () => {
  for (const [date, asOf, hours] of [
    ["2024-03-10", "2024-03-10T16:00:00Z", 11],
    ["2024-11-03", "2024-11-03T17:00:00Z", 13],
  ] as const) {
    const periods = summarizeBillableTime(
      { ...context, timeZone: "America/New_York", weekStartsOn: "sunday", asOf },
      [work("spanning", "2024-01-01T00:00:00Z", "2024-12-01T00:00:00Z")],
    );
    assert.equal(periods.today.startDate, date);
    assert.equal(periods.week.startDate, date);
    assert.equal(periods.today.actualSeconds, hours * 3600);
    assert.equal(periods.week.actualSeconds, hours * 3600);
    assert.equal(periods.today.baselineSeconds, 9 * 3600);
    assert.equal(periods.today.utilizationPercent, 100 * hours / 9);
  }
});

test("invalid intervals and fractional seconds fail instead of corrupting totals", () => {
  const start = "2025-12-24T10:00:00Z";
  for (const end of ["2025-12-24T09:00:00Z", "2025-12-24T11:00:00", "2025-12-24T11:00:00.000001Z"]) {
    assert.throws(() => summarizeBillableTime(context, [work("invalid", start, end)]), RangeError);
  }
});

test("v1 rejects second 60 in the snapshot, start and end before calculating durations", () => {
  const lastSecond = "2016-12-31T23:59:59Z";
  const nextMinute = "2017-01-01T00:00:00Z";
  const utc = { ...context, timeZone: "UTC", asOf: nextMinute };
  const invalidSecond = { name: "RangeError", message: "Clock seconds must be between 00 and 59" };

  for (const leapSecond of boundaries.rejectedInstants) {
    assert.throws(() => summarizeBillableTime({ ...utc, asOf: leapSecond }, []), invalidSecond);
    assert.throws(() => summarizeBillableTime(utc, [work("start", leapSecond, nextMinute)]), invalidSecond);
    assert.throws(() => summarizeBillableTime(utc, [work("end", lastSecond, leapSecond)]), invalidSecond);
  }
  assert.equal(summarizeBillableTime(utc, [work("valid", lastSecond, nextMinute)]).week.actualSeconds, 1);
});

test("duplicates in either order cannot turn second 60 into second 59", () => {
  const utc = { ...context, timeZone: "UTC", asOf: "2017-01-01T00:00:00Z" };
  const leapSecond = "2017-01-01T08:59:60+09:00";
  const start59 = work("same-id", "2016-12-31T23:59:59Z", utc.asOf);
  const end59 = work("same-id", "2016-12-31T23:59:58Z", "2016-12-31T23:59:59Z");
  for (const [valid, invalid] of [
    [start59, { ...start59, start: leapSecond }],
    [end59, { ...end59, end: leapSecond }],
  ]) {
    for (const entries of [[valid, invalid], [invalid, valid]]) {
      assert.throws(() => summarizeBillableTime(utc, entries), {
        name: "RangeError", message: "Clock seconds must be between 00 and 59",
      });
    }
  }

  const repeat = work("same-id", "2017-01-01T08:59:59+09:00", "2017-01-01T09:00:00+09:00");
  for (const entries of [[start59, repeat], [repeat, start59]]) {
    assert.equal(summarizeBillableTime(utc, entries).week.actualSeconds, 1);
  }
});
