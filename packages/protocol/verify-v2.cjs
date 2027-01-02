const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const Ajv = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats");

const read = file => JSON.parse(readFileSync(join(__dirname, file), "utf8"));
const ajv = new Ajv();
addFormats(ajv);
for (const name of ["sync.schema.json", "sync-v2.schema.json"]) ajv.addSchema(read(name), name);
const v1 = name => ajv.getSchema("sync.schema.json#/$defs/" + name);
const v2 = name => ajv.getSchema("sync-v2.schema.json#/$defs/" + name);

const typeChecks = [
  'import type { operations } from "./api";',
  'type Body<T> = T extends { content: { "application/json": infer B } } ? B : never;',
  'type Request<O extends keyof operations> = Body<operations[O]["requestBody"]>;',
  'type Response<O extends keyof operations, S extends keyof operations[O]["responses"]> = Body<operations[O]["responses"][S]>;',
];
const errors = {400: "InvalidRequest", 401: "CredentialExpired", 409: "EventConflict", 410: "CodeInvalid",
  422: "UnsupportedVersion", 429: "TooManyRequests"};
function example(operation, schema, value, status) {
  assert.ok(schema(value), JSON.stringify(value) + ajv.errorsText(schema.errors));
  const type = status ? `Response<"${operation}", ${status}>` : `Request<"${operation}">`;
  typeChecks.push(`(${JSON.stringify(value)} satisfies ${type});`);
  return value;
}
const sync = (value, status) => example("syncDeviceEvents", v2(status === 200 ? "Receipt" : status ? errors[status] : "Batch"), value, status);
const register = (value, status) => example("registerDevice", v2(status < 300 ? "Registered" : status ? errors[status] : "Registration"), value, status);
const report = (value, status) => example("reportDeviceStatus", v2(status === 200 ? "StatusReceipt" : status ? errors[status] : "Status"), value, status);

// Rules which JSON Schema leaves out: a real calendar day, and an interval of up to 24 hours.
function validBatch(request) {
  return v2("Batch")(request) && request.events.every(({ start, end }) => {
    const seconds = (Date.parse(end) - Date.parse(start)) / 1000;
    return seconds > 0 && seconds <= 86400;
  });
}

// An in-memory receiver of both versions. Each device has one sequence of positions.
function receive(stored, request, authorizedDevice, persistLimit = Infinity) {
  const version = request.protocolVersion;
  const reply = code => ({protocolVersion: version, code});
  if (!authorizedDevice) return reply("credentialExpired");
  if (version !== 1 && version !== 2) return {protocolVersion: 2, code: "unsupportedVersion"};
  if (!(version === 1 ? v1("Batch") : validBatch)(request)) return reply("invalidRequest");
  if (request.deviceId !== authorizedDevice) return reply("credentialExpired");
  const next = new Map(stored);
  for (const event of request.events) {
    for (const [position, previous] of next) {
      if (position !== event.position && previous.eventId !== event.eventId) continue;
      try {
        assert.deepEqual(previous, event);
      } catch {
        return reply("eventConflict");
      }
    }
    next.set(event.position, event);
  }
  for (const event of request.events.slice(0, persistLimit)) stored.set(event.position, event);
  if (persistLimit < request.events.length) return undefined;
  let receivedThrough = 0;
  while (stored.has(receivedThrough + 1)) receivedThrough++;
  return {protocolVersion: version, deviceId: authorizedDevice, receivedThrough};
}

const retry = read("examples/v2/retry.json");
const device = retry.request.deviceId;
const stored = new Map();
assert.equal(receive(stored, sync(retry.request), device, retry.disconnectAfter), undefined);
assert.equal(stored.size, retry.disconnectAfter);
for (let i = 0; i < 2; i++) assert.deepEqual(receive(stored, sync(retry.retry), device), sync(retry.response, 200));
assert.deepEqual({stored: stored.size, pending: retry.request.events.filter(e => e.position > retry.response.receivedThrough).length}, retry.expected);

const mixed = read("examples/v2/after-v1.json");
const upgraded = new Map();
assert.deepEqual(receive(upgraded, example("syncDeviceEvents", v1("Batch"), mixed.v1Request), device),
  example("syncDeviceEvents", v1("Receipt"), mixed.v1Response, 200));
assert.deepEqual(receive(upgraded, sync(mixed.request), device), sync(mixed.response, 200));
assert.deepEqual(receive(upgraded, sync(mixed.conflictingRequest), device), sync(mixed.conflictResponse, 409));
assert.deepEqual(receive(upgraded, mixed.v1Request, device), {...mixed.v1Response, receivedThrough: 3});

const conflict = read("examples/v2/conflict.json");
const kept = new Map();
receive(kept, sync(conflict.original), device);
for (const request of conflict.requests) assert.deepEqual(receive(kept, sync(request), device), sync(conflict.response, 409));
assert.deepEqual([...kept.values()], conflict.original.events);

const expired = read("examples/v2/expired.json");
const unsupported = read("examples/v2/unsupported-version.json");
const invalid = read("examples/v2/invalid.json");
assert.deepEqual(receive(new Map(), sync(expired.request), null), sync(expired.response, 401));
assert.deepEqual(receive(new Map(), expired.request, "demo-other"), expired.response);
for (const request of unsupported.requests) assert.deepEqual(receive(new Map(), request, device), sync(unsupported.response, 422));
for (const request of invalid.requests) {
  assert.equal(validBatch(request), false, JSON.stringify(request));
  assert.deepEqual(receive(new Map(), request, device), sync(invalid.response, 400));
}
for (const request of invalid.accepted) assert.equal(receive(new Map(), sync(request), device).receivedThrough, 1);
const refusals = read("examples/v2/refused-credential.json");
for (const {response} of refusals.cases) sync(response, 401);
for (const response of refusals.invalidResponses) assert.equal(v2("CredentialExpired")(response), false, JSON.stringify(response));
assert.equal(v1("CredentialExpired")({...refusals.cases[0].response, protocolVersion: 1}), false);
const many = length => ({...retry.request, events: Array.from({length}, (_, i) =>
  ({...retry.request.events[0], eventId: "interval-" + (i + 1), position: i + 1}))});
assert.equal(receive(new Map(), many(500), device).receivedThrough, 500);
assert.deepEqual(receive(new Map(), many(501), device), invalid.response);

const sha256 = text => createHash("sha256").update(text).digest("hex");
function normalizeCode(text) {
  const symbols = text.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");
  return /^[0-9A-HJKMNP-TV-Z]{20}$/.test(symbols) ? symbols : null;
}
// One code registers one digest. The same pair is answered again until the code expires.
function registrar(pairing, result) {
  let digest;
  return ({at, request}) => {
    if (!v2("Registration")(request)) return {status: 400};
    if (normalizeCode(request.code) !== normalizeCode(pairing.code) || at >= pairing.expiresAt ||
        (digest && digest !== request.credentialSha256)) return {status: 410};
    const status = digest ? 200 : 201;
    digest = request.credentialSha256;
    return {status, response: result};
  };
}
const lost = read("examples/v2/registration-lost-response.json");
const reconnection = read("examples/v2/reconnection.json");
for (const {credential} of [lost, reconnection]) assert.match(credential, /^[A-Za-z0-9_-]{43}$/);
for (const [scenario, result] of [[lost, lost.steps[0].response], [reconnection, reconnection.steps[0].response]]) {
  const answer = registrar(scenario.pairing, result);
  for (const step of scenario.steps) {
    assert.equal(step.request.credentialSha256, sha256(scenario.credential));
    register(step.request);
    assert.deepEqual(answer(step), {status: step.status, response: register(step.response, step.status)});
    assert.ok(!JSON.stringify([step.request, step.response]).includes(scenario.credential));
  }
}
const {before, steps: [reconnected]} = reconnection;
assert.deepEqual({...reconnected.response, expiresAt: before.expiresAt}, before);
assert.ok(reconnected.response.expiresAt > before.expiresAt);

const refused = read("examples/v2/registration-code-invalid.json");
const answer = registrar(refused.pairing);
register(refused.response, 410);
for (const step of refused.steps) assert.equal(answer({...step, request: register(step.request)}).status, step.status, step.reason);

const input = read("examples/v2/registration-code-input.json");
for (const code of input.sameCode) assert.equal(normalizeCode(code), normalizeCode(input.code), code);
for (const code of input.otherCode) assert.equal(normalizeCode(code), null, code);

const malformed = read("examples/v2/registration-invalid.json");
register(malformed.response, 400);
register(malformed.tooManyRequests.response, 429);
for (const request of malformed.requests) assert.equal(v2("Registration")(request), false, JSON.stringify(request));

const status = read("examples/v2/status.json");
report(status.request);
assert.equal(status.status, 200);
report(status.response, 200);
for (const response of status.invalidResponses) assert.equal(v2("StatusReceipt")(response), false, JSON.stringify(response));
report(status.invalidResponse, 400);
report(status.expiredResponse, 401);
for (const request of status.invalid) assert.equal(v2("Status")(request), false, JSON.stringify(request));

typeChecks.push(
  "// @ts-expect-error A v2 interval needs its workspace.",
  `({protocolVersion: 2, deviceId: "demo-device", events: [{eventId: "a", position: 1, start: "", end: ""}]} satisfies Request<"syncDeviceEvents">);`,
  "// @ts-expect-error A refused code cannot serve as a registration.",
  `(${JSON.stringify(refused.response)} satisfies Response<"registerDevice", 201>);`,
);
writeFileSync(process.argv[2], typeChecks.join("\n") + "\n");
console.log("Sync v2 fixtures passed: intervals, mixed versions, registration replay, refused codes, reconnection and status.");
