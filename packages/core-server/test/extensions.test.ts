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

test("grants receive the client being resolved so a registration can grant any listed client", async () => {
  const scope = { issuer: "https://issuer.example", subject: "owner", connectionId: "endpoint",
    userId: "user", memberId: "member", organizationId: "organization" };
  const asked: string[] = [];
  const config: ExtensionConfiguration = {
    installed: [{ name: "月別", extension: { id: "monthly", apiVersion: 1, handlers: { screen: () => "ok" } },
      grants: (_identity, clientId) => { asked.push(clientId); return [{ clientId, month: "2025-12", fields: [] }]; } }],
    readMonth: () => undefined,
  };
  for (const client of ["a", "b"]) {
    const scoped = scopedExtension(config, config.installed[0], scope, client);
    assert.deepEqual(scoped.screenMonths, ["2025-12"]);
    assert.equal(await scoped.prepare("2025-12", "screen")!(() => {}), "ok");
  }
  assert.deepEqual(asked, ["a", "b"]);
});
