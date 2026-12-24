import assert from "node:assert/strict";
import test from "node:test";
import { scopedExtension, type ExtensionConfiguration } from "../extensions/registry.ts";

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
  const scoped = (client: string, organizationId = scope.organizationId) =>
    scopedExtension(config, config.installed[0], { ...scope, organizationId }, client);
  const extension = scoped("a");
  assert.deepEqual(extension.screenMonths, []);
  assert.equal(extension.prepare(month, "screen"), null);
  assert.equal(extension.prepare("2026-01", "api"), null);
  assert.equal(scoped("a", "other").prepare(month, "api"), null);
  assert.deepEqual(calls, []);
  const invoke = extension.prepare(month, "api")!;
  assert.equal(await invoke(check), '{"actualSeconds":0}');
  assert.equal(await scoped("b").prepare("2026-01", "api")!(check), "{}");
  await assert.rejects(invoke(() => { throw new Error("Owner signed out"); }));
  assert.deepEqual(calls, ["read", "api", "api"]);
});
