import assert from "node:assert/strict";
import test from "node:test";
import december from "../../../spec/v1/examples/contracts/response.json" with { type: "json" };
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import update from "../../../spec/v1/examples/contracts/update.json" with { type: "json" };
import saved from "../../../spec/v1/examples/contracts/saved.json" with { type: "json" };
import { VersionConflict } from "../work/contracts.ts";
import { adjustmentFilter, forecastGuidance } from "../work/assessment.ts";
import { duration, estimate } from "../src/duration.ts";
import { forecastLabel } from "../work/forecastLabel.ts";
import { demoWorkSource } from "../work/demo.ts";
import { limitInput, parseLimit } from "../work/limit.ts";

function demo(stateExample = false, values = new Map<string, string>()) {
  return demoWorkSource(stateExample, () => ({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
  }), async (_key, change) => change());
}

test("filtering keeps undetermined clients visible alongside confirmed adjustments", async () => {
  const [below, above] = (await demo().readMonth(december.month)).clients;
  const [preparing, unavailable] = (await demo(true).readMonth(december.month)).clients;
  assert.match(forecastGuidance({ ...preparing, projectForecasts: [] })!, /「案件の所属」で取引先と適用日/);
  assert.match(forecastGuidance({ ...preparing, projectForecasts: [{ projectId: "dev", status: "preparing", seconds: null }] })!, /日が変わってから再取得/);
  // A later month has no project forecasts yet.
  assert.match(forecastGuidance(preparing)!, /対象の月になり/);
  assert.match(forecastGuidance(unavailable)!, /接続設定を確認して再試行/);
  assert.equal(forecastGuidance(below), null);
  const project = { projectId: "dev", status: "available" as const, seconds: 1 };
  assert.equal(forecastGuidance({ ...below, projectForecasts: [project] }), null);
  assert.match(forecastGuidance({ ...below, projectForecasts: [project, { ...project, historyDays: 3 }, { ...project, historyDays: 9 }] })!, /履歴がまだ3日分/);
  assert.deepEqual(adjustmentFilter([below, unavailable]), { visible: [below, unavailable], adjustments: 1, undetermined: 1 });
  assert.deepEqual(adjustmentFilter([preparing, above]), { visible: [preparing, above], adjustments: 1, undetermined: 1 });
  assert.deepEqual(adjustmentFilter([preparing, unavailable]), { visible: [preparing, unavailable], adjustments: 0, undetermined: 2 });
  const { clients: past } = await demo().readMonth("2025-11");
  assert.deepEqual(adjustmentFilter(past), { visible: [], adjustments: 0, undetermined: 0 });
});

test("the normal demo retains existing versions while state examples have independent writes", async () => {
  const existing = { ...saved, version: 7 };
  const values = new Map([["work-demo:v1:2025-12:a", JSON.stringify(existing)]]);
  const normal = demo(false, values);
  const example = demo(true, values);
  assert.deepEqual((await normal.readMonth(december.month)).clients[0].contract, existing);
  const [a, b] = (await example.readMonth(december.month)).clients;
  assert.deepEqual(a.contract, states.clients[0].contract);
  const beforeNovember = await normal.readMonth("2025-11");
  const changedB = await example.saveContract({ ...b.contract, maximumSeconds: 25 * 3600 });
  const [normalA, normalB] = (await normal.readMonth(december.month)).clients;
  assert.deepEqual(normalA.contract, existing);
  assert.deepEqual(normalB, december.clients[1]);
  const changedA = await normal.saveContract({ ...existing, minimumSeconds: 39 * 3600 });
  assert.equal(changedA.version, 8);
  const exampleAfter = await example.readMonth(december.month);
  assert.deepEqual(exampleAfter.clients[0], a);
  assert.deepEqual(exampleAfter.clients[1].contract, changedB);
  await assert.rejects(normal.saveContract(existing), VersionConflict);
  await assert.rejects(example.saveContract(b.contract), VersionConflict);
  const novemberB = beforeNovember.clients[1].contract;
  await example.saveContract({ ...novemberB, maximumSeconds: 0 });
  assert.deepEqual(await normal.readMonth("2025-11"), beforeNovember);
  assert.deepEqual((await example.readMonth(december.month)).clients[1].contract, changedB);
});

test("monthly response, update and saved version match the public examples", async () => {
  const source = demo();
  assert.deepEqual((await source.readMonth(december.month)).clients, december.clients);
  const before = await source.readMonth("2025-11");
  assert.deepEqual(await source.saveContract(update), saved);
  await assert.rejects(source.saveContract({ ...update, maximumSeconds: null }), VersionConflict);
  const [a, b] = (await source.readMonth(december.month)).clients;
  assert.deepEqual(a.contract, saved);
  assert.equal(a.forecast.status, "within");
  assert.deepEqual(a.actual, december.clients[0].actual);
  assert.deepEqual(b, december.clients[1]);
  assert.deepEqual(await source.readMonth("2025-11"), before);
  assert.deepEqual((await demo(true).readMonth(december.month)).clients, states.clients);
});

test("unset, zero and empty limits stay distinct; stale creates and invalid bounds leave the winner intact", async () => {
  const source = demo();
  const [a, b] = (await source.readMonth("2025-11")).clients;
  assert.equal(b.contract.version, 0);
  const zero = await source.saveContract({ ...b.contract, maximumSeconds: 0 });
  await assert.rejects(source.saveContract({ ...b.contract, minimumSeconds: 1 }), VersionConflict);
  await assert.rejects(source.saveContract({ ...zero, minimumSeconds: 1 }), RangeError);
  const current = await source.readMonth("2025-11");
  assert.deepEqual(current.clients[0], a);
  assert.deepEqual(current.clients[1].contract, { ...b.contract, maximumSeconds: 0, version: 1 });
  await source.saveContract({ ...zero, maximumSeconds: null });
  assert.deepEqual((await source.readMonth("2025-11")).clients[1].contract, { ...b.contract, version: 2 });
  assert.deepEqual((await source.readMonth(december.month)).clients, december.clients);
  assert.deepEqual((await source.readMonth("2025-10")).clients, []);
});

test("the editor round trips integer seconds, optional limits and decimal hours", () => {
  for (const seconds of [null, 0, 1, 60, 3600, 36001, Number.MAX_SAFE_INTEGER]) {
    assert.equal(parseLimit(limitInput(seconds)), seconds);
  }
  for (const [input, result] of [["37.5", 135000], ["0.07", 252], ["0.002500", 9]] as const) {
    assert.equal(parseLimit(input), result);
  }
  for (const invalid of ["-1", "0.001", "1:99:00", "NaN", "1e20", "9007199254740991"]) {
    assert.equal(parseLimit(invalid), undefined);
  }
});

test("estimates read as rounded minutes while recorded time stays exact", () => {
  const seconds = 92 * 3600 + 49 * 60 + 39;
  assert.equal(duration(seconds), "92h49分39秒");
  assert.deepEqual([seconds, 3600, 3629, 3630, 90, 30, 29, 1, 0].map(estimate),
    ["約92h50分", "約1h", "約1h", "約1h1分", "約2分", "約1分", "1分未満", "1分未満", "約0h"]);
  assert.equal(forecastLabel({ status: "aboveMaximum", seconds, differenceSeconds: 6 }), "1分未満超過見込み");
  assert.equal(forecastLabel({ status: "belowMinimum", seconds, differenceSeconds: 7841 }), "約2h11分不足見込み");
  assert.equal(forecastLabel({ status: "within", seconds, differenceSeconds: 0 }), "契約内");
});
