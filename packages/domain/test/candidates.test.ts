import assert from "node:assert/strict";
import test from "node:test";
import contracts from "../../../spec/v1/examples/contracts/input.json" with { type: "json" };
import summary from "../../../spec/v1/examples/summary/input.json" with { type: "json" };
import boundaries from "../../../spec/v1/examples/summary/instant-boundaries.json" with { type: "json" };
import expected from "../../../spec/v1/examples/summary/response.json" with { type: "json" };
import { findUnregisteredTime } from "../candidates/index.ts";

const at = (second: number) => `2025-12-24T12:00:${String(second).padStart(2, "0")}Z`;
const span = (start: number, end: number) => ({ start: at(start), end: at(end) });
const context = { memberId: "member-self", asOf: at(50) };
const registered = (start: number, end: number) => ({ memberId: context.memberId, ...span(start, end) });

test("duplicate, nested, overlapping and touching device intervals form one interval", () => {
  const laptop = [span(24, 30), span(10, 20)];
  const desktop = [span(20, 25), span(10, 20), span(11, 12)];
  for (const activity of [[...laptop, ...desktop], [...desktop, ...laptop]]) {
    assert.deepEqual(findUnregisteredTime(context, activity, []), {
      intervals: [span(10, 30)], seconds: 20,
    });
  }
});

test("a registered interval can span several activity windows and split another", () => {
  const activity = [span(5, 20), span(22, 25), span(30, 45)];
  const entries = [
    registered(2, 5), registered(11, 31), registered(11, 31), registered(8, 14),
    registered(35, 37), registered(37, 40), registered(45, 48),
  ];
  assert.deepEqual(findUnregisteredTime(context, activity, entries), {
    intervals: [span(5, 8), span(31, 35), span(40, 45)], seconds: 12,
  });
  assert.deepEqual(findUnregisteredTime(context, [], entries), { intervals: [], seconds: 0 });
});

test("subtract the member's nonbillable work, break, other client and running timer", () => {
  const activity = [
    // A device working on A also observes the full day registered to B.
    { start: "2025-12-08T09:00:00+09:00", end: "2025-12-08T17:00:00+09:00", projectId: "dev" },
    // Nonbillable work and a break occupy the first 90 minutes; the next entry is another member's.
    { start: "2025-12-10T09:00:00+09:00", end: "2025-12-10T11:30:00+09:00", projectId: "dev" },
    { start: "2025-12-24T19:59:59+09:00", end: "2025-12-24T21:30:00+09:00", projectId: "dev" },
  ];
  assert.deepEqual(findUnregisteredTime(contracts.context, activity, contracts.entries), {
    intervals: [
      { start: "2025-12-10T01:30:00Z", end: "2025-12-10T02:30:00Z" },
      { start: "2025-12-24T10:59:59Z", end: "2025-12-24T11:00:00Z" },
    ],
    seconds: 3601,
  });
});

test("a snapshot clips activity and both completed and open registrations", () => {
  const activity = [span(40, 55), span(55, 59)];
  const open = (start: number) => ({ memberId: context.memberId, start: at(start), end: null });
  for (const entry of [open(50), open(51), registered(50, 55)]) {
    assert.deepEqual(findUnregisteredTime(context, activity, [entry]), {
      intervals: [span(40, 50)], seconds: 10,
    });
  }
  for (const entry of [open(40), registered(35, 55)]) {
    assert.deepEqual(findUnregisteredTime(context, activity, [entry]), { intervals: [], seconds: 0 });
  }
});

test("increasing today's public candidate total leaves its eight registered hours intact", () => {
  const day = expected.periods.today;
  const activity = summary.candidates.filter(row => row.start.startsWith(day.startDate));
  const entries = summary.entries.filter(row => row.start.startsWith(day.startDate));
  const originalEntries = structuredClone(entries);
  const billableSeconds = () => entries
    .filter(row => row.memberId === summary.context.memberId && row.kind === "work" && row.billable)
    .reduce((sum, row) => sum + (Date.parse(row.end) - Date.parse(row.start)) / 1000, 0);

  assert.equal(billableSeconds(), day.actual.seconds);
  const original = findUnregisteredTime(summary.context, [...activity, ...activity], entries);
  assert.equal(original.seconds, day.candidates.seconds);
  const extra = { start: "2025-12-24T17:15:00+09:00", end: "2025-12-24T17:16:00+09:00" };
  const expanded = findUnregisteredTime(summary.context, [...activity, extra], entries);
  assert.equal(expanded.seconds, day.candidates.seconds + 60);
  assert.deepEqual(entries, originalEntries);
  assert.equal(billableSeconds(), day.actual.seconds);
});

test("invalid instants and non-positive completed intervals are rejected", () => {
  const invalidEnds = [at(10), at(9), "2026-02-30T12:00:00Z", "2025-12-24T12:00:11", "2025-12-24T12:00:11.001Z"];
  for (const end of invalidEnds) {
    assert.throws(() => findUnregisteredTime(context, [{ start: at(10), end }], []), RangeError);
  }
  assert.throws(() => findUnregisteredTime(context, [], [registered(11, 10)]), RangeError);
});

test("offsets at the limits of four-digit years survive subtraction, clipping and re-input", () => {
  for (const [minute, offset] of [["0000-01-01T00:00", "+01:00"], ["9999-12-31T23:59", "-01:00"]]) {
    const instant = (second: number) => `${minute}:${second}${offset}`;
    const snapshot = { memberId: "member-self", asOf: instant(58) };
    const activity = [{ start: instant(55), end: instant(59) }];
    const entries = [{ memberId: snapshot.memberId, start: instant(56), end: instant(57) }];
    const result = findUnregisteredTime(snapshot, activity, entries);
    assert.deepEqual(result, {
      intervals: [
        { start: instant(55), end: instant(56) },
        { start: instant(57), end: instant(58) },
      ],
      seconds: 2,
    });
    assert.deepEqual(findUnregisteredTime(snapshot, result.intervals, entries), result);
  }
});

test("public one-second intervals round-trip and leap-second labels are rejected", () => {
  for (const interval of boundaries.oneSecondIntervals) {
    const snapshot = { ...context, asOf: interval.end };
    const result = findUnregisteredTime(snapshot, [interval], []);
    assert.deepEqual(result, { intervals: [interval], seconds: 1 });
    assert.deepEqual(findUnregisteredTime(snapshot, result.intervals, []), result);
  }
  for (const asOf of boundaries.rejectedInstants) {
    assert.throws(() => findUnregisteredTime({ ...context, asOf }, [], []), RangeError);
  }
});
