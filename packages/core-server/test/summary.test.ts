import assert from "node:assert/strict";
import test from "node:test";
import { loadDemoInputs } from "../summary/demo.ts";
import { monthlyContracts, timeSummary, type ContractStore, type SummarySources } from "../summary/service.ts";
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import unconnected from "../../../spec/v1/examples/summary/unconnected.json" with { type: "json" };

const inputs = () => loadDemoInputs(new URL("../../../spec/v1/examples/", import.meta.url));
const unavailable = async (): Promise<never> => { throw new Error("Reading failed"); };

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
