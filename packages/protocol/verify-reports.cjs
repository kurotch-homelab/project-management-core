const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const Ajv = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats");

const read = file => JSON.parse(readFileSync(join(__dirname, file), "utf8"));
const ajv = new Ajv();
addFormats(ajv);
ajv.addSchema(read("reports.schema.json"), "reports");
const valid = (schema, value) => ajv.validate("reports#/$defs/" + schema, value);

const typeChecks = [
  'import type { operations } from "./reports-api";',
  'type Request<O extends keyof operations> = operations[O]["requestBody"]["content"]["application/json"];',
  'type Response<O extends keyof operations, S extends keyof operations[O]["responses"]> =',
  '  operations[O]["responses"][S] extends { content: { "application/json": infer T } } ? T : never;',
];
function example(schema, type, value) {
  assert.ok(valid(schema, value), schema + ": " + ajv.errorsText());
  typeChecks.push(`(${JSON.stringify(value)} satisfies ${type});`);
  return value;
}
const errorSchemas = { 400: "InvalidRequest", 401: "CredentialExpired", 409: "LeaseExpired", 422: "UnsupportedVersion" };

const materials = read("examples/v2/report-materials.json");
const batch = example("MaterialBatch", 'Request<"sendDeviceMaterials">', materials.request);
const other = example("MaterialBatch", 'Request<"sendDeviceMaterials">', materials.otherDevice.request);
// The owner keeps one copy per material ID, whichever device sends it first.
const stored = new Map();
function receive({ deviceId, items }) {
  for (const item of items) if (!stored.has(item.materialId)) stored.set(item.materialId, item.text);
  return { protocolVersion: 2, deviceId, accepted: [...new Set(items.map(item => item.materialId))] };
}
const receipt = example("MaterialReceipt", 'Response<"sendDeviceMaterials", 200>', materials.response);
assert.deepEqual(receive(batch), receipt);
assert.deepEqual(receive(batch), receipt);
assert.deepEqual(receive(other), example("MaterialReceipt", 'Response<"sendDeviceMaterials", 200>', materials.otherDevice.response));
assert.deepEqual({ stored: stored.size, text: stored.get(other.items[0].materialId) }, materials.expected);
const [item] = batch.items;
const withText = text => ({ ...batch, items: [{ ...item, text }] });
assert.ok(valid("MaterialBatch", withText("𠮷".repeat(4000))));
for (const invalid of [...materials.invalid, withText("𠮷".repeat(4001)), withText(" \n"),
  { ...batch, items: Array(101).fill(item) }, { ...batch, protocolVersion: 1 }]) {
  assert.equal(valid("MaterialBatch", invalid), false, JSON.stringify(invalid).slice(0, 200));
}
for (const [status, body] of Object.entries(materials.errors)) {
  example(errorSchemas[status], `Response<"sendDeviceMaterials", ${status}>`, body);
}

const generation = read("examples/v2/report-generation.json");
example("Claim", 'Request<"claimGeneration">', generation.claim.request);
const job = example("Job", 'Response<"claimGeneration", 200>', generation.claim.response);
assert.equal(valid("Job", { ...job, prompt: "a".repeat(400_001) }), false);
example("Heartbeat", 'Request<"extendGeneration">', generation.heartbeat.request);
for (const result of [generation.result.request, ...generation.failures]) {
  example("Result", 'Request<"finishGeneration">', result);
  assert.equal(result.lease, job.lease);
}
for (const [schema, values] of Object.entries(generation.invalid)) {
  for (const value of values) assert.equal(valid(schema, value), false, JSON.stringify(value));
}
for (const [status, body] of Object.entries(generation.errors)) {
  example(errorSchemas[status], `Response<"finishGeneration", ${status}>`, body);
}
typeChecks.push("// @ts-expect-error A failure cannot also carry text.",
  `(${JSON.stringify({ ...generation.failures[0], error: "unknown" })} satisfies Request<"finishGeneration">);`);
writeFileSync(process.argv[2], typeChecks.join("\n") + "\n");
console.log("Report fixtures passed: duplicate materials from two devices, claim, lease, result and failures.");
