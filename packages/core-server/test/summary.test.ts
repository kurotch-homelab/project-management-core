import assert from "node:assert/strict";
import test from "node:test";
import { loadDemoInputs } from "../summary/demo.ts";
import { summaryRoutes } from "../summary/routes.ts";
import { monthlyContracts, timeSummary, type ContractStore, type SummarySources } from "../summary/service.ts";
import type { TimeEntry } from "@project-management/domain/time";
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import unconnected from "../../../spec/v1/examples/summary/unconnected.json" with { type: "json" };

const inputs = () => loadDemoInputs(new URL("../../../spec/v1/examples/", import.meta.url));
const unavailable = async (): Promise<never> => { throw new Error("Reading failed"); };

test("owner forecasts use earlier local dates and exclude archived projects from future hours", async () => {
  const context: SummarySources["context"] = { connectionId: "read", memberId: "owner", organizationId: "org",
    timeZone: "Asia/Tokyo", weekStartsOn: "monday", asOf: "2024-03-01T12:00:00Z" };
  const projects = ["active", "archived"].map(id => ({ id, clientId: id, from: "2024-01-01", untilExclusive: null }));
  const entries = projects.flatMap(({ id: projectId }) => [16, 23].map(date => ({
    id: projectId + date, memberId: context.memberId, projectId, kind: "work" as const, billable: true,
    start: `2024-02-${date}T00:00:00Z`, end: `2024-02-${date}T00:00:05Z`,
  })));
  entries.push({ ...entries[0], id: "recorded", projectId: "archived", start: "2024-02-29T15:00:00Z", end: "2024-02-29T15:00:03Z" });
  const input: SummarySources = {
    context, clients: projects.map(({ id }) => ({ id, name: id })),
    async readRecords() { return { entries, projects, archivedProjectIds: new Set(["archived"]) }; },
    async readDeviceActivity() { return { status: "unconnected" }; },
  };
  const month = await monthlyContracts(input, { read: async () => null, save: unavailable }, "2024-03");
  // Five Fridays at five seconds on the active project. The archived project keeps its actuals.
  assert.deepEqual(month.clients.map(c => [c.actual.seconds, c.forecast.seconds]), [[0, 25], [3, 3]]);
  assert.equal(month.clients[1].forecastSample, undefined);

  const firstDay = await monthlyContracts({ ...input,
    async readRecords() { return { projects, entries: [{ ...entries[0], memberId: "someone-else" }] }; },
  }, { read: async () => null, save: unavailable }, "2024-03");
  assert.ok(firstDay.clients.every(c => c.actual.seconds === 0 && c.forecast.status === "preparing"));
});

test("January forecasts use December work on newly confirmed projects without moving another client's rows", async () => {
  const { sources } = await inputs();
  const context = { ...sources.context, asOf: "2026-01-01T03:00:00Z" };
  const projects = [{ id: "new", clientId: "a", from: "2026-01-01", untilExclusive: null },
    { id: "new", clientId: "b", from: "2025-12-25", untilExclusive: "2025-12-26" }];
  const row = (id: string, date: string, projectId: string | null): TimeEntry => ({ id, projectId, memberId: context.memberId,
    kind: "work", billable: true, start: date + "T00:00:00Z", end: date + "T01:00:00Z" });
  const entries = [
    // Two different accounts, normalized by the organization reader, register the same hour.
    row("account-one", "2025-12-18", "new"), row("account-two", "2025-12-18", "new"),
    row("confirmed-other", "2025-12-25", "new"), row("unassigned", "2025-12-25", null),
    row("unconfirmed", "2025-12-25", "unknown"), row("archived", "2025-12-25", "old"),
    row("worked", "2026-01-01", "new"),
  ];
  const source: SummarySources = { context, clients: sources.clients, readDeviceActivity: sources.readDeviceActivity,
    async readRecords() { return { entries, projects: [...projects, { ...projects[0], id: "old" }], archivedProjectIds: new Set(["old"]) }; } };
  const store = { read: async () => null, save: unavailable };
  const [a, b] = (await monthlyContracts(source, store, "2026-01")).clients;
  assert.equal(a.actual.seconds, 3600);
  assert.equal(a.forecast.seconds, 5 * 3600);
  assert.deepEqual(a.forecastSample, { method: "weekday", from: "2025-12-18", through: "2025-12-31" });
  assert.deepEqual(b.projectForecasts, []);
  assert.equal(b.forecast.status, "preparing");
  // The owner may ask for one client only. Its numbers are those of the full answer, unlike under a limited grant.
  const api = summaryRoutes(source, store);
  const whole = await (await api.request("/monthly-contracts?month=2026-01")).json();
  const selected = await (await api.request("/monthly-contracts?month=2026-01&clientId=a")).json();
  assert.deepEqual(selected.clients, whole.clients.slice(0, 1));
  assert.equal(selected.clients[0].forecast.seconds, 5 * 3600);
  assert.ok("unattributed" in whole && !("unattributed" in selected));
  const grant = new Set(["a"]);
  const limited = await monthlyContracts(source, store, "2026-01", grant);
  const visibleOnly = { ...source, async readRecords() { return { projects, entries: entries.slice(-1) }; } };
  assert.deepEqual(limited, await monthlyContracts(visibleOnly, store, "2026-01", grant));
  // The owner's preview for a connected app shows exactly the limited numbers.
  const preview = await api.request("/monthly-contracts?month=2026-01&clientId=a&basis=selectedClients");
  assert.deepEqual((await preview.json()).clients, JSON.parse(JSON.stringify(limited.clients)));
  for (const query of ["basis=selectedClients", "clientId=a&basis=other", "clientId=a&basis="]) {
    assert.equal((await api.request("/monthly-contracts?month=2026-01&" + query)).status, 400);
  }
  assert.deepEqual(limited.clients[0].forecast, { status: "preparing", seconds: null, differenceSeconds: null });
  const short = await monthlyContracts({ ...source, context: { ...context, asOf: "2026-01-03T03:00:00Z" },
    async readRecords() { return { projects, entries: [entries.at(-1)!] }; } }, store, "2026-01");
  assert.deepEqual(short.clients[0].forecastSample, { method: "completedDays", from: "2026-01-01", through: "2026-01-02" });
});

test("period totals, attribution and device gaps follow changed records across midnight", async () => {
  const { sources } = await inputs();
  const work = await sources.readRecords("summary");
  const entry = {
    ...work.entries[0], projectId: "care", start: "2025-12-23T23:59:58+09:00", end: "2025-12-24T00:00:03+09:00",
  };
  const input: SummarySources = {
    ...sources,
    async readRecords() {
      return { entries: [entry, entry], projects: [
        { id: "care", clientId: "a", from: "2025-12-01", untilExclusive: "2025-12-24" },
        { id: "care", clientId: "b", from: "2025-12-24", untilExclusive: null },
      ] };
    },
    async readDeviceActivity() {
      return { status: "available", intervals: [
        { start: "2025-12-23T23:59:55+09:00", end: "2025-12-24T00:00:07+09:00" },
        { start: "2025-12-24T00:00:01+09:00", end: "2025-12-24T00:00:08+09:00" },
      ] };
    },
  };
  const { periods } = await timeSummary(input);
  assert.deepEqual(periods.week.actual.breakdown, [
    { date: "2025-12-23", clientId: "a", projectId: "care", seconds: 2 },
    { date: "2025-12-24", clientId: "b", projectId: "care", seconds: 3 },
  ]);
  assert.deepEqual(Object.values(periods).map(p => [p.actual.seconds, p.candidates.seconds]), [[3, 5], [5, 8], [5, 8]]);
  const monthly = await monthlyContracts({
    ...input, async readForecast() { return { status: "available", seconds: 0 }; },
  }, { read: async () => null, save: unavailable }, "2025-12");
  assert.deepEqual(monthly.clients.map(c => [c.actual.seconds, c.forecast.seconds, c.contract.version]), [[2, 0, 0], [3, 0, 0]]);
});

test("only a unique client on the local day receives project seconds, regardless of history order", async () => {
  const { sources } = await inputs();
  const memberships = [
    { id: "p", clientId: "a", from: "2025-12-21", untilExclusive: "2025-12-23" },
    { id: "p", clientId: "a", from: "2025-12-21", untilExclusive: "2025-12-22" },
    { id: "p", clientId: "b", from: "2025-12-22", untilExclusive: "2025-12-24" },
    { id: "q", clientId: "c", from: "2025-12-01", untilExclusive: null },
  ];
  function work(id: string, projectId: string | null, start: string, end: string) {
    return { id, projectId, memberId: sources.context.memberId, kind: "work", billable: true, start, end } as const;
  }
  // Tokyo midnight is 15:00 UTC. Two half-hours fall on the disputed local day.
  const entries = [
    work("start-overlap", "p", "2025-12-21T14:59:58Z", "2025-12-21T15:30:00Z"),
    work("end-overlap", "p", "2025-12-22T14:30:00Z", "2025-12-22T15:00:03Z"),
    work("gap", "p", "2025-12-24T00:00:00Z", "2025-12-24T00:00:06Z"),
    work("unassigned", null, "2025-12-24T01:00:00Z", "2025-12-24T01:00:07Z"),
    work("other-project", "q", "2025-12-24T02:00:00Z", "2025-12-24T02:00:08Z"),
  ];
  const breakdown = [
    { date: "2025-12-21", clientId: "a", projectId: "p", seconds: 2 },
    { date: "2025-12-22", clientId: null, projectId: "p", seconds: 3600 },
    { date: "2025-12-23", clientId: "b", projectId: "p", seconds: 3 },
    { date: "2025-12-24", clientId: null, projectId: "p", seconds: 6 },
    { date: "2025-12-24", clientId: null, projectId: null, seconds: 7 },
    { date: "2025-12-24", clientId: "c", projectId: "q", seconds: 8 },
  ];
  const store: ContractStore = {
    read: async (_, key) => ({ ...key, minimumSeconds: 7200, maximumSeconds: 10800, version: 1 }),
    save: unavailable,
  };
  for (const projects of [memberships, memberships.toReversed()]) {
    const input: SummarySources = {
      ...sources, clients: [...sources.clients, { id: "c", name: "C社" }],
      async readRecords() { return { entries, projects }; },
    };
    const { periods } = await timeSummary(input);
    assert.deepEqual(periods.month.actual, { status: "available", seconds: 3626, breakdown });
    assert.equal(periods.week.actual.seconds, 3624);
    assert.equal(periods.today.actual.seconds, 21);

    const { clients } = await monthlyContracts(input, store, "2025-12");
    assert.deepEqual(clients.map(c => [
      c.contract.clientId, c.actual.seconds, c.neededToMinimumSeconds, c.remainingToMaximumSeconds,
    ]), [["a", 2, 7198, 10798], ["b", 3, 7197, 10797], ["c", 8, 7192, 10792]]);
    for (const client of clients) {
      assert.deepEqual(client.actual.breakdown, breakdown.filter(row => row.clientId === client.contract.clientId));
    }
  }
});

test("published summary has display rates and details from one billable total per period", async () => {
  const { sources } = await inputs();
  const { periods } = await timeSummary(sources);
  const rates = Object.values(periods).map(p => {
    assert.equal(p.actual.status, "available");
    assert.equal(p.actual.seconds, p.actual.breakdown.reduce((s, r) => s + r.seconds, 0));
    return Number((100 * p.actual.seconds / p.baselineSeconds).toFixed(1));
  });
  assert.deepEqual(rates, [88.9, 27, 43]);
  const unknown = periods.month.actual.breakdown?.filter(r => r.date === "2025-12-19");
  assert.deepEqual(unknown?.map(r => [r.clientId, r.projectId, r.seconds]), [[null, "care", 21600], [null, null, 3600]]);
});

test("unconnected, failed and confirmed empty sources remain distinct", async () => {
  const { sources, contracts } = await inputs();
  const empty: SummarySources = {
    ...sources,
    async readRecords() { return { entries: [], projects: [] }; },
    async readDeviceActivity() { return { status: "unconnected" }; },
    async readForecast() { return { status: "preparing", seconds: null }; },
  };
  assert.deepEqual(await timeSummary(empty), unconnected);
  for (const [readDeviceActivity, expected] of [
    [async () => ({ status: "available", intervals: [] } as const), { status: "available", seconds: 0 }],
    [unavailable, { status: "unavailable", seconds: null }],
  ] as const) {
    const { periods } = await timeSummary({ ...empty, readDeviceActivity });
    assert.deepEqual(periods.month.candidates, expected);
    assert.equal(periods.month.actual.seconds, 0);
  }
  const failed = await timeSummary({ ...sources, readRecords: unavailable });
  assert.deepEqual(failed.periods.today.actual, { status: "unavailable", seconds: null, breakdown: null });
  assert.deepEqual(failed.periods.today.candidates, { status: "unavailable", seconds: null });

  const store: ContractStore = {
    read: async (_, key) => contracts.find(c => c.clientId === key.clientId && c.month === key.month) ?? null,
    save: unavailable,
  };
  assert.deepEqual(await monthlyContracts({
    ...empty, async readRecords() { return { entries: [], projects: [], unavailableClientIds: ["b"] }; },
  }, store, "2025-12"), states);
  const noForecast = await monthlyContracts({ ...sources, readForecast: unavailable }, store, "2025-12");
  assert.equal(noForecast.clients[0].actual.seconds, 100800);
  assert.deepEqual(noForecast.clients[0].forecast, { status: "unavailable", seconds: null, differenceSeconds: null });
});

test("each month says how much billable time no client row contains", async () => {
  const { sources } = await inputs();
  const { memberId } = sources.context;
  const entry = (id: string, date: string, projectId: string | null, minutes: number, extra = {}): TimeEntry => ({ id, projectId, memberId,
    kind: "work", billable: true, start: date + "T01:00:00Z", end: date + "T01:" + String(minutes).padStart(2, "0") + ":00Z", ...extra });
  const projects = [{ id: "ended", clientId: "a", from: "2025-10-01", untilExclusive: "2025-11-10" },
    { id: "open", clientId: "a", from: "2025-12-05", untilExclusive: null }, { id: "elsewhere", clientId: "gone", from: "2025-01-01", untilExclusive: null }];
  const entries = [entry("1", "2025-11-09", "ended", 10), entry("2", "2025-11-10", "ended", 20), entry("3", "2025-11-11", "ended", 1),
    entry("4", "2025-11-11", "elsewhere", 4), entry("5", "2025-11-12", null, 30), entry("6", "2025-11-12", "ended", 40, { billable: false }),
    entry("7", "2025-12-04", "open", 3), entry("8", "2025-12-05", "open", 5)];
  const store = { read: async () => null, save: unavailable };
  const input = { ...sources, readForecast: undefined, async readRecords() { return { entries, projects }; } };
  const month = async (value: string, source: SummarySources = input) => monthlyContracts(source, store, value);
  const minutes = (projects: number, inProjects: number, without: number) =>
    ({ status: "available", projects, projectSeconds: inProjects * 60, withoutProjectSeconds: without * 60 });
  assert.deepEqual((await month("2025-11")).unattributed, minutes(2, 25, 30));
  assert.deepEqual((await month("2025-12")).unattributed, minutes(1, 3, 0));
  // An ended project without work, a month without records and a month to come have nothing to tell.
  for (const empty of ["2025-10", "2024-01", "2026-01"]) assert.deepEqual((await month(empty)).unattributed, minutes(0, 0, 0));
  // Together with the client rows it is the owner's total of the current month.
  const december = await month("2025-12");
  const listed = december.clients.reduce((sum, client) => sum + client.actual.seconds!, 0);
  assert.equal(listed + 180, (await timeSummary(input)).periods.month.actual.seconds);

  const unknown = { status: "unavailable", projects: null, projectSeconds: null, withoutProjectSeconds: null };
  for (const value of ["2025-11", "2025-12"]) {
    assert.deepEqual((await month(value, { ...input, readRecords: unavailable })).unattributed, unknown);
    assert.deepEqual((await month(value, { ...input, async readRecords() { return { entries, projects, unavailableClientIds: ["b"] }; } })).unattributed, unknown);
    assert.ok(!("unattributed" in await monthlyContracts(input, store, value, new Set(["a"]))));
  }
});

test("a selected client receives only confirmed dates, even when global candidates and a different client are available", async () => {
  const { sources } = await inputs();
  const all = await timeSummary(sources);
  assert.ok((all.periods.month.candidates.seconds ?? 0) > 0);
  const { periods } = await timeSummary(sources, false, new Set(["b"]));
  for (const period of ["today", "week", "month"] as const) {
    const expected = all.periods[period].actual.breakdown!.filter(row => row.clientId === "b");
    assert.deepEqual(periods[period].actual.breakdown, expected);
    assert.equal(periods[period].actual.seconds, expected.reduce((sum, row) => sum + row.seconds, 0));
    assert.deepEqual(periods[period].candidates, { status: "unattributed", seconds: null });
  }
  const b = new Set(["b"]);
  const empty: SummarySources = { ...sources, async readDeviceActivity() { return { status: "available", intervals: [] }; } };
  assert.deepEqual((await timeSummary(empty, false, b)).periods, periods);
  assert.deepEqual((await timeSummary(empty)).periods.today.candidates, { status: "available", seconds: 0 });
  for (const failure of [{ readDeviceActivity: unavailable }, { readRecords: unavailable }]) {
    const failed = await timeSummary({ ...sources, ...failure }, false, b);
    assert.deepEqual(failed.periods.today.candidates, { status: "unavailable", seconds: null });
  }
  const partial: SummarySources = { ...sources, async readRecords(dataset) {
    return { ...await sources.readRecords(dataset), unavailableClientIds: ["a"] };
  } };
  assert.deepEqual((await timeSummary(partial, false, new Set(["b"]))).periods, periods);
  assert.equal((await timeSummary(partial, false, new Set(["a"]))).periods.month.actual.seconds, null);
});

test("scoped forecast coverage starts when an overnight record first belongs to the selected client", async () => {
  const { sources } = await inputs();
  const { context } = sources;
  const result = await monthlyContracts({ context, clients: [{ id: "b", name: "B社" }],
    async readRecords() { return {
      entries: [{ id: "overnight", projectId: "p", memberId: context.memberId, kind: "work", billable: true,
        start: "2025-12-22T14:59:59Z", end: "2025-12-22T15:00:01Z" }],
      projects: [
        { id: "p", clientId: "a", from: "2025-12-01", untilExclusive: "2025-12-23" },
        { id: "p", clientId: "b", from: "2025-12-23", untilExclusive: null },
      ],
    }; },
    readDeviceActivity: sources.readDeviceActivity,
  }, { read: async () => null, save: unavailable }, "2025-12", new Set(["b"]));
  assert.equal(result.clients[0].actual.seconds, 1);
  assert.equal(result.clients[0].forecast.status, "noLimits");
});

test("current-month project forecasts add up to the client forecast and are omitted for other months", async () => {
  const context: SummarySources["context"] = { connectionId: "read", memberId: "owner", organizationId: "org",
    timeZone: "Asia/Tokyo", weekStartsOn: "monday", asOf: "2025-12-24T03:00:00Z" };
  const projects = [
    { id: "dev", clientId: "a", from: "2025-01-01", untilExclusive: null },
    { id: "care", clientId: "a", from: "2025-01-01", untilExclusive: null },
    { id: "support", clientId: "b", from: "2025-01-01", untilExclusive: null },
  ];
  // Weekday work over the last three weeks gives a complete two-week trend.
  const entries: TimeEntry[] = [];
  for (let day = 1; day <= 23; day++) {
    const date = `2025-12-${String(day).padStart(2, "0")}`;
    if ([0, 6].includes(new Date(date + "T00:00:00Z").getUTCDay())) continue;
    for (const [projectId, hours] of [["dev", 3], ["care", 1], ["support", 2]] as const) {
      entries.push({ id: projectId + day, memberId: "owner", projectId, kind: "work" as const, billable: true,
        start: `${date}T00:00:00Z`, end: `${date}T0${hours}:00:00Z` });
    }
  }
  const input: SummarySources = {
    context, clients: [{ id: "a", name: "A社" }, { id: "b", name: "B社" }],
    async readRecords() { return { entries, projects }; },
    async readDeviceActivity() { return { status: "unconnected" }; },
  };
  const store: ContractStore = { read: async () => null, save: unavailable };
  const { clients } = await monthlyContracts(input, store, "2025-12");
  for (const client of clients) {
    assert.equal(client.forecast.status === "noLimits" && typeof client.forecast.seconds, "number");
    const rows = client.projectForecasts!;
    assert.deepEqual(rows.map(row => row.projectId).sort(),
      projects.filter(p => p.clientId === client.contract.clientId).map(p => p.id).sort());
    assert.ok(rows.every(row => row.status === "available"));
    assert.equal(rows.reduce((sum, row) => sum + row.seconds!, 0), client.forecast.seconds);
    for (const row of rows) {
      const actual = client.actual.breakdown!.filter(r => r.projectId === row.projectId).reduce((s, r) => s + r.seconds, 0);
      assert.ok(row.seconds! >= actual, "a forecast never drops below recorded work");
    }
  }
  const past = await monthlyContracts(input, store, "2025-11");
  assert.ok(past.clients.every(client => !("projectForecasts" in client)));
  const failed = await monthlyContracts({ ...input, readRecords: unavailable }, store, "2025-12");
  assert.ok(failed.clients.every(client => !("projectForecasts" in client)));
});
