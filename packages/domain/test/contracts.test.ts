import assert from "node:assert/strict";
import test from "node:test";
import inputs from "../../../spec/v1/examples/contracts/input.json" with { type: "json" };
import expected from "../../../spec/v1/examples/contracts/response.json" with { type: "json" };
import { evaluateMonthlyContract, type MonthlyTotals } from "../contracts/index.ts";

const december = { clientId: "a", month: "2025-12" };
const contract = { ...december, minimumSeconds: 10, maximumSeconds: 20 };
const totals: MonthlyTotals = {
  ...december,
  actualSeconds: 12,
  forecast: { status: "available", seconds: 15 },
};

test("both clients match the public December contract examples", () => {
  for (const row of expected.clients) {
    const { clientId } = row.contract;
    const month = expected.month;
    const limits = inputs.contracts.find(item => item.clientId === clientId && item.month === month);
    const projection = inputs.forecasts.find(item => item.clientId === clientId && item.month === month);
    assert.ok(limits && projection);
    const assessment = evaluateMonthlyContract(limits, {
      clientId, month, actualSeconds: row.actual.seconds,
      forecast: { status: "available", seconds: projection.seconds },
    });
    assert.deepEqual(assessment, {
      neededToMinimumSeconds: row.neededToMinimumSeconds,
      remainingToMaximumSeconds: row.remainingToMaximumSeconds,
      forecast: row.forecast,
    });
  }
});

test("both forecast boundaries are inclusive to the second", () => {
  for (const [seconds, status, differenceSeconds] of [
    [9, "belowMinimum", 1], [10, "within", 0], [15, "within", 0],
    [20, "within", 0], [21, "aboveMaximum", 1],
  ] as const) {
    const result = evaluateMonthlyContract(contract, { ...totals, forecast: { status: "available", seconds } });
    assert.deepEqual(result.forecast, { status, seconds, differenceSeconds });
  }
});

test("actuals at and past the maximum retain zero and negative remaining seconds", () => {
  for (const [actualSeconds, remaining] of [[19, 1], [20, 0], [21, -1]] as const) {
    const result = evaluateMonthlyContract(contract, {
      ...totals, actualSeconds, forecast: { status: "available", seconds: 22 },
    });
    assert.equal(result.neededToMinimumSeconds, 0);
    assert.equal(result.remainingToMaximumSeconds, remaining);
    assert.deepEqual(result.forecast, { status: "aboveMaximum", seconds: 22, differenceSeconds: 2 });
  }
});

test("each limit can be blank and a zero limit counts as set", () => {
  for (const [minimumSeconds, maximumSeconds, seconds, status, differenceSeconds] of [
    [10, null, 9, "belowMinimum", 1],
    [10, null, 21, "within", 0],
    [null, null, 0, "noLimits", 0],
    [0, null, 0, "within", 0],
    [null, 0, 0, "within", 0],
    [0, 0, 1, "aboveMaximum", 1],
  ] as const) {
    const result = evaluateMonthlyContract({ ...december, minimumSeconds, maximumSeconds }, {
      ...december, actualSeconds: 0, forecast: { status: "available", seconds },
    });
    assert.deepEqual(result, {
      neededToMinimumSeconds: minimumSeconds,
      remainingToMaximumSeconds: maximumSeconds,
      forecast: { status, seconds, differenceSeconds },
    });
  }
});

test("unavailable actuals suppress the forecast while zero actuals retain both distances", () => {
  assert.deepEqual(evaluateMonthlyContract(contract, { ...totals, actualSeconds: null }), {
    neededToMinimumSeconds: null, remainingToMaximumSeconds: null,
    forecast: { status: "unavailable", seconds: null, differenceSeconds: null },
  });
  for (const status of ["preparing", "unavailable", "pastMonth"] as const) {
    assert.deepEqual(evaluateMonthlyContract(contract, {
      ...totals, actualSeconds: 0, forecast: { status, seconds: null },
    }), {
      neededToMinimumSeconds: 10, remainingToMaximumSeconds: 20,
      forecast: { status, seconds: null, differenceSeconds: null },
    });
  }
});

test("totals cannot be applied to another client or month", () => {
  assert.throws(() => evaluateMonthlyContract(contract, { ...totals, clientId: "b" }), RangeError);
  assert.throws(() => evaluateMonthlyContract(contract, { ...totals, month: "2025-11" }), RangeError);
});

test("invalid seconds and inverted limits are rejected", () => {
  assert.throws(() => evaluateMonthlyContract({ ...contract, minimumSeconds: -1 }, totals), RangeError);
  assert.throws(() => evaluateMonthlyContract({ ...contract, maximumSeconds: 20.5 }, totals), RangeError);
  assert.throws(() => evaluateMonthlyContract({ ...contract, minimumSeconds: 21 }, totals), RangeError);
  assert.throws(() => evaluateMonthlyContract(contract, { ...totals, actualSeconds: NaN }), RangeError);
  assert.throws(() => evaluateMonthlyContract(contract, {
    ...totals, forecast: { status: "available", seconds: Number.MAX_SAFE_INTEGER + 1 },
  }), RangeError);
});
