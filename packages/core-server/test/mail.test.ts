import assert from "node:assert/strict";
import test from "node:test";
import { composeSummary, previousPeriod } from "../mail/summary.ts";
import type { ContractStore, SummarySources } from "../summary/service.ts";

const context: SummarySources["context"] = { asOf: "2024-02-29T15:00:00Z", timeZone: "Asia/Tokyo",
  weekStartsOn: "monday", connectionId: "fixture", organizationId: "org", memberId: "owner" };
const limits = new Map([["a", 4], ["b", 3], ["c", 0]]);
const contracts: ContractStore = {
  async read(_, key) {
    assert.equal(key.month, "2024-02");
    const limit = limits.get(key.clientId);
    return limit === undefined ? null : { ...key, minimumSeconds: limit, maximumSeconds: limit, version: 1 };
  },
  async save() { throw new Error("Read only"); },
};

test("previous periods follow the local midnight, week, month, leap day and year boundaries", () => {
  for (const [asOf, week, month, days] of [
    ["2024-02-29T14:59:59Z", "2024-02-19", "2024-01-01", 31],
    ["2024-02-29T15:00:00Z", "2024-02-19", "2024-02-01", 29],
    ["2024-03-03T15:00:00Z", "2024-02-26", "2024-02-01", 29],
    ["2023-12-31T15:00:00Z", "2023-12-25", "2023-12-01", 31],
    ["2025-03-31T15:00:00Z", "2025-03-24", "2025-03-01", 31],
  ] as const) {
    const clock = { ...context, asOf };
    assert.equal(previousPeriod(clock, "weekly").startDate, week);
    assert.equal(previousPeriod(clock, "weekly").baselineSeconds, 7 * 32400);
    assert.equal(previousPeriod(clock, "monthly").startDate, month);
    assert.equal(previousPeriod(clock, "monthly").baselineSeconds, days * 32400);
  }
});

test("completed month uses attributed actuals and excludes other people, breaks and candidate overlaps", async () => {
  const base = { id: "one", memberId: "owner", kind: "work" as const, billable: true, projectId: "a",
    start: "2024-02-29T14:59:56Z", end: "2024-02-29T15:10:00Z" };
  const source: SummarySources = {
    context, clients: ["a", "b", "c", "d"].map(id => ({ id, name: id.toUpperCase() + "社" })),
    async readRecords() { return { entries: [base, base, { ...base, memberId: "other", id: "two" },
      { ...base, billable: false, id: "three" }, { ...base, kind: "break", id: "break" },
      { ...base, id: "five", projectId: "c", start: "2024-02-29T14:59:59Z" }],
      projects: ["a","b","c"].map(id => ({ id, clientId: id, from: "2024-02-01", untilExclusive: null })) }; },
    async readDeviceActivity() { return { status: "available", intervals: [
      { start: "2024-02-29T14:59:50Z", end: "2024-02-29T15:01:00Z" }] }; },
  };
  const { text } = await composeSummary("monthly", source, contracts);
  for (const expected of ["登録済みの請求可能時間　5秒", "未登録の候補時間　6秒", "基準 261時間",
    "A社　実績 4秒（下限 4秒・上限 4秒）　契約内", "B社　実績 0秒（下限 3秒・上限 3秒）　3秒不足",
    "C社　実績 1秒（下限 0秒・上限 0秒）　1秒超過", "契約未設定"]) assert.ok(text.includes(expected), expected);
  const failed = await composeSummary("monthly", { ...source, async readRecords() { throw new Error(); } }, contracts);
  for (const expected of ["登録済みの請求可能時間　取得できません", "未登録の候補時間　取得できません", "稼働率　取得できません",
    "実績 取得できません", "判定できません"]) assert.ok(failed.text.includes(expected));
  const week = await composeSummary("weekly", { ...source, async readDeviceActivity() { return {status: "unconnected"}; } }, contracts);
  assert.ok(week.text.includes("未登録の候補時間　未接続"));
  assert.doesNotMatch(week.text, /取引先|社/);
});

test("monthly utilization rounds at the same decimal boundary as the Web", async () => {
  const source: SummarySources = {
    context: { ...context, asOf: "2024-05-01T00:00:00+09:00" },
    clients: [],
    async readRecords() {
      return { projects: [], entries: [{ id: "april", memberId: "owner", projectId: null,
        kind: "work", billable: true, start: "2024-04-01T00:00:00Z", end: "2024-04-01T00:24:18Z" }] };
    },
    async readDeviceActivity() { return { status: "available", intervals: [] }; },
  };
  const { text } = await composeSummary("monthly", source, contracts);
  assert.match(text, /登録済みの請求可能時間　24分18秒/);
  assert.match(text, /未登録の候補時間　0秒/);
  assert.match(text, /稼働率　0\.2%（基準 270時間）/);
});
