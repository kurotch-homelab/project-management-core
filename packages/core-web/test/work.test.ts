import assert from "node:assert/strict";
import test from "node:test";
import december from "../../../spec/v1/examples/contracts/response.json" with { type: "json" };
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import update from "../../../spec/v1/examples/contracts/update.json" with { type: "json" };
import saved from "../../../spec/v1/examples/contracts/saved.json" with { type: "json" };
import { VersionConflict } from "../work/contracts.ts";
import { demoWorkSource } from "../work/demo.ts";
import { limitInput, parseLimit } from "../work/limit.ts";

function demo(stateExample = false) {
  const values = new Map<string, string>();
  return demoWorkSource(stateExample, () => ({
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
  }), async (_key, change) => change());
}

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
