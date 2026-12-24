import assert from "node:assert/strict";
import test from "node:test";
import { scopedRegistry, type ExtensionConfiguration } from "../extensions/registry.ts";

test("trusted registrations supply only their own client's months, fields and handlers", async () => {
  const scope = { issuer: "https://issuer.example", subject: "owner", connectionId: "endpoint",
    userId: "user", memberId: "member", organizationId: "organization" };
  const month = "2025-12";
  const calls: string[] = [];
  const config: ExtensionConfiguration = {
    installed: [{ name: "月別実績", extension: { id: "monthly", apiVersion: 1, handlers: {
      api: ({ data }) => { calls.push("api"); return JSON.stringify(data); },
    } }, grants: identity => identity.organizationId === scope.organizationId ? [
      { clientId: "a", month, fields: ["actualSeconds"] },
      { clientId: "b", month: "2026-01", fields: [] },
    ] : [] }],
    readMonth(identity, target, fields) {
      assert.deepEqual(identity, scope);
      assert.deepEqual(target, { clientId: "a", month });
      assert.deepEqual(fields, ["actualSeconds"]);
      calls.push("read");
      return { ...target, actualSeconds: 0, maximumSeconds: 3600 };
    },
  };
  const check = () => {};
  const registry = scopedRegistry(config, scope, "a");
  assert.deepEqual(registry.entries.get("monthly")?.screenMonths, []);
  await assert.rejects(registry.invoke("missing", "api", month, check));
  await assert.rejects(registry.invoke("monthly", "screen", month, check));
  await assert.rejects(registry.invoke("monthly", "api", "2026-01", check));
  await assert.rejects(scopedRegistry(config, { ...scope, organizationId: "other" }, "a").invoke("monthly", "api", month, check));
  assert.deepEqual(calls, []);
  assert.equal(await registry.invoke("monthly", "api", month, check), '{"actualSeconds":0}');
  assert.equal(await scopedRegistry(config, scope, "b").invoke("monthly", "api", "2026-01", check), "{}");
  await assert.rejects(registry.invoke("monthly", "api", month, () => { throw new Error("Owner signed out"); }));
  assert.deepEqual(calls, ["read", "api", "api", "read"]);
});
