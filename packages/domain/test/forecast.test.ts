import assert from "node:assert/strict";
import test from "node:test";
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import weekdays from "../../../spec/v1/examples/contracts/project-weekdays.json" with { type: "json" };
import { evaluateMonthlyContract } from "../contracts/index.ts";
import { forecastMonth, type ForecastInput } from "../forecast/index.ts";

const hour = 3600;
const dev = { clientId: "a", id: "dev", from: "2024-01-01", untilExclusive: null };
const care = { ...dev, id: "care", untilExclusive: "2025-12-25" };
const support = { ...dev, clientId: "b", id: "support" };

function work(date: string, project: { clientId: string; id: string }, seconds: number) {
  return { date, clientId: project.clientId, projectId: project.id, seconds };
}

const input = {
  today: "2025-12-29", month: "2025-12", historyFrom: "2025-12-15",
  projects: [dev, care, support], absentDates: ["2025-12-30"],
  breakdown: [
    work("2025-12-01", support, 2 * hour),
    work("2025-12-15", dev, 9 * hour), work("2025-12-22", dev, 9 * hour),
    work("2025-12-16", care, 4 * hour), work("2025-12-17", care, 4 * hour),
    work("2025-12-17", support, 5 * hour), work("2025-12-24", support, 9 * hour),
    work("2025-12-29", dev, 2 * hour),
  ],
} satisfies ForecastInput;
const available = (seconds: number) => ({ status: "available", seconds });
const preparing = { status: "preparing", seconds: null };
const unavailable = { status: "unavailable", seconds: null };

test("the last Tuesday goes to Tuesday's project and future membership cannot claim unassigned history", () => {
  const projects = [
    { ...dev, id: "monday" }, { ...support, id: "tuesday" },
    { ...dev, id: "future", clientId: "c", from: "2026-12-30" },
  ];
  const breakdown = weekdays.clients.flatMap(row => row.actual.breakdown);
  const result = forecastMonth({ month: weekdays.month, today: "2026-12-29", historyFrom: "2026-12-15",
    projects, absentDates: [], breakdown: [...breakdown,
      { date: "2026-12-21", projectId: "future", clientId: null, seconds: 1800 }] });
  for (const { contract, forecast, projectForecasts } of weekdays.clients) {
    const row = result.clients.find(r => r.clientId === contract.clientId)!;
    assert.deepEqual(evaluateMonthlyContract(contract, { ...row, clientId: contract.clientId }).forecast, forecast);
    assert.deepEqual(result.projects.filter(r => r.clientId === contract.clientId)
      .map(r => ({ projectId: r.projectId, ...r.forecast })), projectForecasts);
  }
  assert.deepEqual(result.forecast, { ...preparing, reason: "membershipHistory" });
});

test("a transferred project waits for usable history, and an idle project remains at zero", () => {
  const moved = { ...dev, clientId: "b", from: input.today };
  const idle = { ...moved, id: "idle" };
  const result = forecastMonth({ ...input, projects: [{ ...dev, untilExclusive: input.today }, moved, idle],
    breakdown: [work("2025-12-22", dev, 10), work(input.today, moved, 1)] });
  assert.deepEqual(result.projects.map(p => p.forecast),
    [available(10), { ...preparing, reason: "membershipHistory" }, available(0)]);
});

test("each project contributes its own remaining weekdays", () => {
  const original = structuredClone(input);
  const result = forecastMonth(input);
  // Monday 9h minus 2h already booked, Tuesday absent, Wednesday 7h on eligible projects.
  assert.deepEqual(result.clients, [
    { clientId: "a", month: "2025-12", actualSeconds: 28 * hour, forecast: available(35 * hour) },
    { clientId: "b", month: "2025-12", actualSeconds: 16 * hour, forecast: available(23 * hour) },
  ]);
  assert.deepEqual(result.projects, [
    { clientId: "a", projectId: "care", actualSeconds: 8 * hour, forecast: available(8 * hour) },
    { clientId: "a", projectId: "dev", actualSeconds: 20 * hour, forecast: available(27 * hour) },
    { clientId: "b", projectId: "support", actualSeconds: 16 * hour, forecast: available(23 * hour) },
  ]);
  assert.equal(result.actualSeconds, 44 * hour);
  assert.deepEqual(result.forecast, available(58 * hour));
  assert.deepEqual(forecastMonth({
    ...input, projects: input.projects.toReversed(), breakdown: input.breakdown.toReversed(),
    unavailableClientIds: [],
  }), result);
  assert.deepEqual(input, original);
});

test("a new month uses completed history across leap day, without adding it to actuals", () => {
  const result = forecastMonth({
    today: "2024-03-01", month: "2024-03", historyFrom: "2024-02-16",
    projects: [dev], absentDates: [],
    breakdown: [work("2024-02-16", dev, 5), work("2024-02-23", dev, 7), work("2024-03-01", dev, 4)],
  });
  assert.equal(result.actualSeconds, 4);
  // Five Fridays at 6 seconds each, including the 4 seconds already registered today.
  assert.deepEqual(result.forecast, available(30));
});

test("short history uses completed days of this month and excludes the partial day", () => {
  const sample = [work("2024-01-31", dev, 1000), work("2024-02-01", dev, 8)];
  const args = {
    today: "2024-02-03", month: "2024-02", historyFrom: "2024-01-31",
    projects: [dev], absentDates: ["2024-02-04"],
  };
  // Feb 1 and the confirmed empty Feb 2 give a 4-second pace. There are
  // 25 future, non-absent days (Feb 5–29). Never carry today's overrun forward.
  for (const [todaySeconds, expected] of [[1, 112], [4, 112], [7, 115]]) {
    const result = forecastMonth({ ...args, breakdown: [...sample, work(args.today, dev, todaySeconds)] });
    assert.equal(result.actualSeconds, 8 + todaySeconds);
    assert.deepEqual(result.forecast, available(expected));
  }
});

test("an absent last day retains its actuals, and a past month has no forecast", () => {
  const args = { ...input, today: "2024-02-29", month: "2024-02", historyFrom: "2024-02-29",
    projects: [dev], absentDates: ["2024-02-29"], breakdown: [work("2024-02-29", dev, 7)] };
  assert.deepEqual(forecastMonth(args).forecast, available(7));
  const past = forecastMonth({ ...args, today: "2024-03-01" });
  assert.equal(past.actualSeconds, 7);
  assert.deepEqual(past.forecast, { status: "pastMonth", seconds: null });
});

test("today's overrun on one project leaves another project's remaining hours intact", () => {
  const monthEnd = { ...input, today: "2025-12-31", historyFrom: "2025-12-17", projects: [dev, support],
    breakdown: [work("2025-12-17", dev, 4), work("2025-12-17", support, 8), work("2025-12-31", dev, 5)] };
  const result = forecastMonth(monthEnd);
  assert.deepEqual(result.projects.map(p => p.forecast), [available(9), available(12)]);
  assert.deepEqual(result.forecast, available(21));
});

test("fractional project estimates round once across clients", () => {
  const extra = { ...dev, id: "extra" };
  const projects = [support, extra, dev];
  const breakdown = projects.map(p => work("2025-12-27", p, 1));
  const args = { ...input, projects, breakdown, historyFrom: "2025-12-27", absentDates: [] };
  const result = forecastMonth(args);
  // Three days at 1.5 seconds = 5 whole seconds, divided 2 + 2 + 1.
  assert.deepEqual(result.forecast, available(8));
  assert.deepEqual(result.projects.map(p => p.forecast), [available(3), available(3), available(2)]);
  assert.deepEqual(result.clients.map(c => c.forecast), [available(6), available(2)]);
  assert.deepEqual(result, forecastMonth({ ...args, projects: projects.toReversed(), breakdown: breakdown.toReversed() }));
});

test("large project estimates subtract only today's own work", () => {
  const result = forecastMonth({
    ...input, today: "2025-12-31", historyFrom: "2025-12-29", projects: [dev, support],
    breakdown: [
      work("2025-12-29", dev, 200_000_002), work("2025-12-30", support, 200_000_000),
      work("2025-12-31", dev, 1),
    ],
  });
  assert.deepEqual(result.projects.map(p => p.forecast), [available(300_000_003), available(300_000_000)]);
  assert.deepEqual(result.forecast, available(600_000_003));
});

test("project eligibility follows half-open membership dates, even if a project moves", () => {
  const newOwner = { ...dev, clientId: "b", from: "2025-12-31" };
  const previous = { ...dev, clientId: "b", untilExclusive: "2025-12-28" };
  const args = {
    ...input, today: "2025-12-30", historyFrom: "2025-12-27", absentDates: [],
    projects: [previous, { ...dev, from: "2025-12-28", untilExclusive: newOwner.from }, newOwner],
    breakdown: [work("2025-12-27", previous, 3), work("2025-12-28", dev, 6)],
  };
  const result = forecastMonth(args);
  assert.deepEqual(result.projects, [
    { clientId: "a", projectId: "dev", actualSeconds: 6, forecast: available(8), historyDays: 2 },
    { clientId: "b", projectId: "dev", actualSeconds: 3, forecast: available(4), historyDays: 1 },
  ]);
  assert.deepEqual(result.forecast, available(12));
});

test("preparing, confirmed zero and retrieval failure remain distinct", () => {
  const args = { ...input, today: "2025-12-01", historyFrom: "2025-11-30",
    projects: [dev], breakdown: [], absentDates: [] };
  const first = forecastMonth(args);
  assert.equal(first.actualSeconds, 0);
  assert.deepEqual(first.forecast, preparing);
  assert.deepEqual(forecastMonth({ ...args, breakdown: [work(args.today, dev, 9)] }).forecast, preparing);
  // A full, retrieved day without work is evidence for the fallback pace.
  assert.deepEqual(forecastMonth({ ...args, today: "2025-12-02" }).forecast, available(0));
  const failed = forecastMonth({ ...args, projects: [dev, support], breakdown: null });
  assert.equal(failed.clients.length, 2);
  for (const row of [failed, ...failed.clients, ...failed.projects]) {
    assert.equal(row.actualSeconds, null);
    assert.deepEqual(row.forecast, unavailable);
  }
});

test("mixed client retrieval matches the public contract states", () => {
  const result = forecastMonth({
    month: states.month, today: "2025-12-24", historyFrom: "2025-12-24",
    projects: [dev, support], absentDates: [], breakdown: [], unavailableClientIds: ["b"],
  });
  assert.deepEqual(result.clients.map(c => [c.actualSeconds, c.forecast.status]), [
    [0, "preparing"], [null, "unavailable"],
  ]);
  for (const { contract, actual, neededToMinimumSeconds, remainingToMaximumSeconds, forecast } of states.clients) {
    const row = result.clients.find(c => c.clientId === contract.clientId);
    assert.ok(row && row.clientId !== null);
    assert.equal(row.actualSeconds, actual.seconds);
    assert.deepEqual(evaluateMonthlyContract(contract, { ...row, clientId: row.clientId }), {
      neededToMinimumSeconds, remainingToMaximumSeconds, forecast,
    });
  }
  assert.equal(result.actualSeconds, null);
  assert.deepEqual(result.forecast, unavailable);
});

test("partial retrieval keeps confirmed actuals and ignores the failed client's partial page", () => {
  const confirmed = [work("2025-12-22", dev, 5), work("2025-12-23", care, 4), work(input.today, dev, 2)];
  const args = { ...input, breakdown: confirmed, unavailableClientIds: ["b", "c"] };
  const result = forecastMonth(args);
  assert.deepEqual(result.clients, [
    { clientId: "a", month: input.month, actualSeconds: 11, forecast: preparing },
    { clientId: "b", month: input.month, actualSeconds: null, forecast: unavailable },
    { clientId: "c", month: input.month, actualSeconds: null, forecast: unavailable },
  ]);
  assert.deepEqual(result.projects, [
    { clientId: "a", projectId: "care", actualSeconds: 4, forecast: available(4) },
    { clientId: "a", projectId: "dev", actualSeconds: 7, forecast: preparing },
    { clientId: "b", projectId: "support", actualSeconds: null, forecast: unavailable },
  ]);
  assert.equal(result.actualSeconds, null);
  assert.deepEqual(result.forecast, unavailable);
  const partial = [
    work("2025-12-22", support, 31), work(input.today, support, 99),
    work(input.today, { clientId: "c", id: "partial" }, 7),
  ];
  assert.deepEqual(forecastMonth({
    ...args, breakdown: [...partial, ...confirmed].toReversed(),
    projects: args.projects.toReversed(), unavailableClientIds: ["c", "b"],
  }), result);
});

test("a complete client keeps a known zero when all remaining days are absent", () => {
  const result = forecastMonth({
    ...input, today: "2025-12-31", absentDates: ["2025-12-31"],
    breakdown: [], unavailableClientIds: ["b"],
  });
  assert.deepEqual(result.clients[0], {
    clientId: "a", month: input.month, actualSeconds: 0, forecast: available(0),
  });
  assert.equal(result.actualSeconds, null);
  assert.deepEqual(result.forecast, unavailable);
  assert.deepEqual(result.clients[1].forecast, unavailable);
});

test("unattributed and ended work retains its actuals without supplying an invented project split", () => {
  const breakdown = [
    work("2025-12-24", care, 12),
    { date: "2025-12-29", clientId: null, projectId: "care", seconds: 1 },
  ];
  const result = forecastMonth({ ...input, breakdown });
  assert.equal(result.actualSeconds, 13);
  assert.deepEqual(result.forecast, available(13));
  assert.deepEqual(result.projects.find(p => p.projectId === "care" && p.clientId === "a")?.forecast, available(12));
  assert.deepEqual(result.projects.find(p => p.clientId === null)?.forecast, available(1));
  assert.deepEqual(result.clients.find(c => c.clientId === "b")?.forecast, available(0));

  const onlyEnded = forecastMonth({ ...input, projects: [care], breakdown });
  assert.deepEqual(onlyEnded.forecast, available(13));
});

test("invalid dates, reversed memberships and non-integer or unrepresentable seconds are rejected", () => {
  assert.throws(() => forecastMonth({ ...input, today: "2025-02-29" }), RangeError);
  assert.throws(() => forecastMonth({ ...input, projects: [{ ...dev, untilExclusive: dev.from }] }), RangeError);
  for (const amount of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => forecastMonth({ ...input, breakdown: [work(input.today, dev, amount)] }), RangeError);
  }
  assert.throws(() => forecastMonth({ ...input, breakdown: [
    work(input.today, dev, Number.MAX_SAFE_INTEGER), work(input.today, support, 1),
  ] }), RangeError);
});

test("a project that came to the client within the window says how many days its pace rests on", () => {
  const days = (result: ReturnType<typeof forecastMonth>) => result.projects.map(p => [p.clientId, p.projectId, p.forecast.seconds, p.historyDays]);
  const before = { ...dev, untilExclusive: "2025-12-26" }, moved = { ...dev, clientId: "b", from: "2025-12-26" };
  // One Friday of two: half of what the client had then, so a shortfall may not be one.
  assert.deepEqual(days(forecastMonth({ ...input, absentDates: [], projects: [before, moved], today: "2025-12-29",
    breakdown: [work("2025-12-22", dev, 10), work("2025-12-26", moved, 8 * hour)] })), [["a", "dev", 10, undefined], ["b", "dev", 8 * hour, 3]]);
  // Work from before the assignment counts from its first day on. A project that only just began has no more than that.
  const late = { ...dev, from: "2025-12-29" };
  const row = { date: "2025-12-24", clientId: null, projectId: "dev", seconds: hour };
  assert.deepEqual(days(forecastMonth({ ...input, absentDates: [], projects: [late], breakdown: [row] })).find(([client]) => client), ["a", "dev", hour / 2, 5]);
  assert.equal(days(forecastMonth({ ...input, absentDates: [], projects: [late], breakdown: [] }))[0][3], 0);
  assert.equal(days(forecastMonth({ ...input, projects: [dev], breakdown: [] }))[0][3], undefined);
});
