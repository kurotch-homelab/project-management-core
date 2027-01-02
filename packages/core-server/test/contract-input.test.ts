import assert from "node:assert/strict";
import test from "node:test";
import { createPool } from "../database/index.ts";
import ids from "../../../spec/v1/examples/contracts/id-boundaries.json" with { type: "json" };
import update from "../../../spec/v1/examples/contracts/update.json" with { type: "json" };
import { ContractStoreError, createMonthlyContractStore } from "../contracts/index.ts";

test("invalid contract keys and exhausted versions are rejected before a DB connection", async t => {
  const pool = createPool({});
  const connect = t.mock.method(pool, "connect", () => { throw new Error("Unexpected DB access"); });
  const store = createMonthlyContractStore(pool);
  t.after(() => store.close());
  const scope = { connectionId: "demo", organizationId: "example", memberId: "member-a" };
  const invalidInput = (err: unknown) => err instanceof ContractStoreError && err.code === "invalidInput";
  for (const id of ids.rejected) {
    for (const field of ["connectionId", "organizationId", "memberId"] as const) {
      const owner = { ...scope, [field]: id };
      await assert.rejects(store.read(owner, update), invalidInput);
      await assert.rejects(store.save(owner, update), invalidInput);
    }
    const contract = { ...update, clientId: id };
    await assert.rejects(store.read(scope, contract), invalidInput);
    await assert.rejects(store.save(scope, contract), invalidInput);
  }
  await assert.rejects(store.save(scope, { ...update, version: Number.MAX_SAFE_INTEGER }), invalidInput);
  assert.equal(connect.mock.callCount(), 0);
});
