import assert from "node:assert/strict";
import test from "node:test";
import {
  EXTENSION_API_VERSION, ExtensionHost, type ExtensionContext, type ExtensionGrant,
  type ExtensionV1, type ReadMonth,
} from "@project-management/extension-api";

const target = { clientId: "a", month: "2025-12" };
const grant: ExtensionGrant = { ...target, fields: ["actualSeconds"] };
const record = { ...target, actualSeconds: 100800, maximumSeconds: 216000, clientName: "A社" };
const otherClient = { ...target, clientId: "b" };
const otherMonth = { ...target, month: "2025-11" };
const surfaces = ["screen", "api", "job"] as const;
const echo = (context: ExtensionContext) => JSON.stringify(context);
const extension: ExtensionV1 = {
  id: "example", apiVersion: EXTENSION_API_VERSION, handlers: { screen: echo, api: echo, job: echo },
};

test("each handler receives a projection for the granted client and month", async () => {
  const host = new ExtensionHost();
  host.register(extension, [grant, { ...otherMonth, fields: ["maximumSeconds"] }]);
  const read: ReadMonth = (scope, fields) => {
    assert.deepEqual(scope, target);
    assert.deepEqual(fields, ["actualSeconds"]);
    return record;
  };
  for (const surface of surfaces) {
    const result = await host.invoke(extension.id, surface, { ...record }, read);
    assert.deepEqual(JSON.parse(result), { ...target, data: { actualSeconds: 100800 } });
  }
  const november = await host.invoke(extension.id, "api", otherMonth, () => ({ ...record, ...otherMonth }));
  assert.deepEqual(JSON.parse(november), { ...otherMonth, data: { maximumSeconds: 216000 } });
});

test("empty host, other clients, months and unregistered operations are denied before reads or handlers", async () => {
  const host = new ExtensionHost();
  let reads = 0;
  let calls = 0;
  const read = () => { reads++; return record; };
  const handle = () => { calls++; return "called"; };
  await assert.rejects(host.invoke(extension.id, "api", target, read), /unavailable/);
  host.register({ ...extension, handlers: { screen: handle, api: handle, job: handle } }, [grant]);
  for (const surface of surfaces) {
    for (const scope of [otherClient, otherMonth]) {
      await assert.rejects(host.invoke(extension.id, surface, scope, read), /unavailable/);
    }
  }
  host.register({ ...extension, id: "screen-only", handlers: { screen: handle } }, [grant]);
  await assert.rejects(host.invoke("screen-only", "job", target, read), /unavailable/);
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});

test("incompatible versions and unknown fields are rejected before registration", async () => {
  const host = new ExtensionHost();
  const unsupported = { ...extension, apiVersion: 2 };
  // @ts-expect-error A JavaScript extension can supply an unknown version.
  assert.throws(() => host.register(unsupported, [grant]), /Unsupported extension API version/);
  // @ts-expect-error Only the documented fields may be granted.
  assert.throws(() => host.register(extension, [grant, { ...otherClient, fields: ["clientName"] }]), /Unknown monthly field/);
  await assert.rejects(host.invoke(extension.id, "api", target, () => record), /unavailable/);
  host.register(extension, [grant]);
  assert.throws(() => host.register(extension, []), /duplicate extension ID/);
});

test("missing or mismatched rows and invalid seconds never reach the handler", async () => {
  const host = new ExtensionHost();
  let calls = 0;
  host.register({ ...extension, handlers: { api: () => { calls++; return ""; } } }, [grant]);
  for (const row of [undefined, { ...record, ...otherClient }, { ...record, ...otherMonth }]) {
    await assert.rejects(host.invoke(extension.id, "api", target, () => row), /Missing data/);
  }
  for (const actualSeconds of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(host.invoke(extension.id, "api", target, () => ({ ...target, actualSeconds })), /Invalid monthly seconds/);
  }
  assert.equal(calls, 0);
});

test("an untyped handler must still return text", async () => {
  const host = new ExtensionHost();
  // @ts-expect-error Exercise a JavaScript handler with a non-text result.
  host.register({ ...extension, handlers: { job: () => 123 } }, [grant]);
  await assert.rejects(host.invoke(extension.id, "job", target, () => record), /Expected a text result/);
});

test("fixed grants preserve zero, null and a scope-only operation", async () => {
  const host = new ExtensionHost();
  const fields: ("actualSeconds" | "maximumSeconds")[] = ["actualSeconds"];
  host.register(extension, [{ ...target, fields }, { ...otherClient, fields: [] }]);
  fields.push("maximumSeconds");
  for (const actualSeconds of [0, null]) {
    const result = await host.invoke(extension.id, "api", target, () => ({ ...record, actualSeconds }));
    assert.deepEqual(JSON.parse(result).data, { actualSeconds });
  }
  const result = await host.invoke(extension.id, "screen", otherClient, () => assert.fail("unexpected read"));
  assert.deepEqual(JSON.parse(result), { ...otherClient, data: {} });
});
