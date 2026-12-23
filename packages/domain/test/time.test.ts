import assert from "node:assert/strict";
import test from "node:test";
import contractInput from "../../../spec/v1/examples/contracts/input.json" with { type: "json" };
import summaryInput from "../../../spec/v1/examples/summary/input.json" with { type: "json" };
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
