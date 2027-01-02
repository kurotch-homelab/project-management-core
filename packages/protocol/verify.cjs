const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const Ajv = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats");

const integerFields = new Set(["protocolVersion", "position", "receivedThrough"]);

function readWireInteger(key, value, {source}) {
  if (typeof value !== "number" || !integerFields.has(key)) return value;

  // Shifting the decimal point leaves an integer only if all digits to its right are zero.
  const [coefficient, exponent = "0"] = source.split(/[eE]/);
  const [whole, fraction = ""] = coefficient.split(".");
  const fractionalPlaces = fraction.length - Number(exponent);
  const hasFraction = fractionalPlaces > 0 && /[1-9]/.test((whole + fraction).slice(-fractionalPlaces));

  // Ajv gets a Number only for an exact safe integer. Preserve rejected tokens for diagnostics.
  return Number.isSafeInteger(value) && !hasFraction ? value : JSON.rawJSON(source);
}

function read(file) {
  return JSON.parse(readFileSync(join(__dirname, file), "utf8"), readWireInteger);
}

const ajv = new Ajv();
addFormats(ajv);
ajv.addSchema(read("sync.schema.json"), "sync");
const validBatch = ajv.getSchema("sync#/$defs/Batch");
const validReceipt = ajv.getSchema("sync#/$defs/Receipt");

// Run both the schema and the generated operation types against the actual JSON literals.
const typeChecks = [
  'import type { operations } from "./api";',
  'type Sync = operations["syncDeviceEvents"];',
  'type Request = Sync["requestBody"]["content"]["application/json"];',
  'type Response<S extends keyof Sync["responses"]> = Sync["responses"][S] extends { content: { "application/json": infer Body } } ? Body : never;',
];
const responseSchemas = {200: "Receipt", 400: "InvalidRequest", 401: "CredentialExpired",
  409: "EventConflict", 422: "UnsupportedVersion"};

function example(value, status) {
  const schema = status ? responseSchemas[status] : "Batch";
  assert.ok(ajv.validate("sync#/$defs/" + schema, value), ajv.errorsText());
  const type = status ? `Response<${status}>` : "Request";
  typeChecks.push(`(${JSON.stringify(value)} satisfies ${type});`);
  return value;
}

const error = code => ({protocolVersion: 1, code});

// Receipt oracle of a receiver which knows v1 only; verify-v2.cjs covers both versions.
// Only the events map survives the simulated disconnection.
function receive(stored, request, authorizedDevice, persistLimit = Infinity) {
  if (!authorizedDevice) return error("credentialExpired");
  const version = request?.protocolVersion;
  if (!Number.isSafeInteger(version) || version < 0) return error("invalidRequest");
  if (version !== 1) return error("unsupportedVersion");
  if (!validBatch(request)) return error("invalidRequest");
  if (request.deviceId !== authorizedDevice) return error("credentialExpired");

  const events = stored.get(authorizedDevice) ?? new Map();
  const byPosition = new Map(events);
  const byId = new Map([...events.values()].map(event => [event.eventId, event.position]));
  for (const event of request.events) {
    const previous = byPosition.get(event.position);
    if ((previous && (previous.eventId !== event.eventId || previous.capturedAt !== event.capturedAt)) ||
        (byId.has(event.eventId) && byId.get(event.eventId) !== event.position)) {
      return error("eventConflict");
    }
    byPosition.set(event.position, event);
    byId.set(event.eventId, event.position);
  }

  for (const event of request.events.slice(0, persistLimit)) events.set(event.position, event);
  stored.set(authorizedDevice, events);
  if (persistLimit < request.events.length) return undefined;

  let receivedThrough = 0;
  while (events.has(receivedThrough + 1)) receivedThrough++;
  return {protocolVersion: 1, deviceId: authorizedDevice, receivedThrough};
}

// Device-side interpretation. Only a matching, plausible receipt can release local events.
function acknowledge(local, current, response) {
  if (!validReceipt(response) || response.deviceId !== local.deviceId ||
      response.receivedThrough > local.highestAllocated) return current;
  return Math.max(current, response.receivedThrough);
}

function counts(stored, request, position) {
  return {
    stored: stored.get(request.deviceId).size,
    pending: request.events.filter(event => event.position > position).length,
  };
}

const retry = read("examples/retry.json");
const request = example(retry.request);
const device = request.deviceId;
const local = {deviceId: device, highestAllocated: 3};
const stored = new Map();
assert.equal(receive(stored, request, device, retry.disconnectAfter), undefined);
assert.deepEqual(counts(stored, request, 0), {stored: 2, pending: 3});
assert.deepEqual(example(retry.retry), request);
assert.deepEqual(retry.expected, {stored: 3, pending: 0});
const receipt = receive(stored, retry.retry, device);
assert.deepEqual(receipt, example(retry.response, 200));
assert.deepEqual(counts(stored, request, acknowledge(local, 0, receipt)), retry.expected);
// Losing even the final response and replaying the entire batch yields the same receipt.
assert.deepEqual(receive(stored, request, device), receipt);
assert.equal(stored.get(device).size, 3);

const reordered = read("examples/reordered.json");
const shuffled = new Map();
const gap = receive(shuffled, example(reordered.laterRequest), device);
assert.deepEqual(gap, example(reordered.gapResponse, 200));
assert.equal(acknowledge(local, 0, gap), 0);
const complete = receive(shuffled, example(reordered.earlierRequest), device);
assert.deepEqual(complete, example(reordered.completeResponse, 200));
const latest = acknowledge(local, 0, complete);
assert.equal(latest, 3);
assert.deepEqual(counts(shuffled, request, acknowledge(local, latest, gap)), reordered.expected);

const expired = read("examples/expired.json");
const old = read("examples/old-version.json");
const invalid = read("examples/invalid.json");
const conflict = read("examples/conflict.json");
const rejected = new Map();
assert.deepEqual(receive(rejected, example(expired.request), null), example(expired.response, 401));
assert.equal(validBatch(old.request), false);
assert.deepEqual(receive(rejected, old.request, device), example(old.response, 422));
assert.equal(validBatch(invalid.request), false);
assert.deepEqual(receive(rejected, invalid.request, device), example(invalid.response, 400));
for (const changed of [{protocolVersion: 2}, {protocolVersion: 9007199254740991}]) {
  assert.deepEqual(receive(rejected, {...request, ...changed}, device), old.response);
}
for (const changed of [
  {protocolVersion: undefined}, {protocolVersion: 2 ** 53}, {protocolVersion: "1"}, {protocolVersion: -1}, {protocolVersion: 1.5}, {deviceId: ""},
  {events: []}, {events: [null]}, {unexpected: true},
]) assert.deepEqual(receive(rejected, {...request, ...changed}, device), invalid.response);
for (const changed of [
  {position: 0}, {position: 1.5}, {position: 2 ** 53}, {eventId: ""}, {eventId: "x\n"},
  {capturedAt: "2025-12-01T09:01:00"}, {capturedAt: "2025-12-01T09:01:60Z"},
]) {
  const malformed = {...request, events: [request.events[0], {...request.events[1], ...changed}]};
  assert.deepEqual(receive(rejected, malformed, device), invalid.response);
}
assert.deepEqual(receive(rejected, request, "demo-other"), expired.response);
assert.equal(rejected.size, 0);

const batches = read("examples/batch-validation.json");
for (const batch of batches.invalid) {
  assert.equal(validBatch(batch), false, JSON.stringify(batch));
  assert.deepEqual(receive(rejected, batch, device), invalid.response);
  assert.equal(rejected.size, 0);
}
const boundaries = new Map();
assert.deepEqual(receive(boundaries, example(batches.valid), device), {
  protocolVersion: 1, deviceId: device, receivedThrough: 1,
});
assert.deepEqual([...boundaries.get(device).keys()], [1, Number.MAX_SAFE_INTEGER]);

const original = example(conflict.original);
receive(rejected, original, device);
assert.deepEqual(receive(rejected, example(conflict.request), device), example(conflict.response, 409));
const first = original.events[0];
for (const changed of [{position: 2}, {capturedAt: "2025-12-02T00:00:00Z"}]) {
  assert.deepEqual(receive(rejected, {...original, events: [{...first, ...changed}]}, device), conflict.response);
}
assert.deepEqual([...rejected.get(device).values()], [first]);
const secondDevice = {...original, deviceId: "demo-other"};
assert.deepEqual(receive(rejected, secondDevice, secondDevice.deviceId),
  {protocolVersion: 1, deviceId: secondDevice.deviceId, receivedThrough: 1});

const replies = read("examples/reply-validation.json");
const partial = acknowledge(local, 0, example(replies.partial, 200));
assert.equal(partial, 1);
let confirmed = partial;
for (const response of replies.advancing) {
  const next = acknowledge(local, confirmed, example(response, 200));
  assert.equal(next, confirmed + 1);
  confirmed = next;
}
assert.equal(confirmed, 3);
for (const response of replies.ignoredReceipts) {
  assert.equal(acknowledge(local, partial, example(response, 200)), partial);
}
for (const response of replies.invalid) {
  for (const schema of Object.values(responseSchemas)) {
    assert.equal(ajv.validate("sync#/$defs/" + schema, response), false, JSON.stringify(response));
  }
  const position = acknowledge(local, partial, response);
  assert.equal(position, partial);
  assert.deepEqual(counts(stored, request, position), {stored: 3, pending: 2});
}
for (const response of [expired.response, old.response, invalid.response, conflict.response]) {
  assert.equal(acknowledge(local, partial, response), partial);
}
// A permissive generated type (for example, unknown) must not silently pass the fixture check.
typeChecks.push(
  "// @ts-expect-error An old request cannot be sent as v1.",
  `(${JSON.stringify(old.request)} satisfies Request);`,
  "// @ts-expect-error A 401 response cannot serve as a receipt.",
  `(${JSON.stringify(expired.response)} satisfies Response<200>);`,
);
writeFileSync(process.argv[2], typeChecks.join("\n") + "\n");
console.log("Sync fixtures passed: interrupted replay, out-of-order events and receipts, expiry, versions and invalid input.");
