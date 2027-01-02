const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Ajv2020 = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats");

function read(name) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, name), "utf8"));
}

const api = require("yaml").parse(fs.readFileSync(path.join(__dirname, "openapi.yaml"), "utf8"));
assert.ok(api.paths["/v1/settings"].put.responses["409"]);
assert.ok(api.components.responses.ConnectionSettings.headers.ETag);
assert.deepEqual(api.paths["/auth/logout"].post.security, []);
for (const path of ["/v1/settings", "/v1/settings/mail", "/v1/settings/mail/{kind}", "/v1/candidates", "/v1/registration", "/v1/registration/review", "/v1/registration/confirm", "/v1/time-summary", "/v1/monthly-contracts", "/v1/projects",
  "/v1/devices", "/v1/devices/pairings", "/v1/devices/{deviceId}", "/v1/devices/{deviceId}/revoke", "/v1/workspaces"]) {
  for (const operation of Object.values(api.paths[path])) {
    assert.deepEqual(operation.security ?? api.security, [{ ownerSession: [] }]);
  }
}

const ajv = new Ajv2020();
addFormats(ajv);
for (const name of fs.readdirSync(__dirname).filter(name => name.endsWith(".schema.json"))) {
  ajv.addSchema(read(name), name);
}

function validate(name, value) {
  const valid = ajv.validate(name + ".schema.json", value);
  assert.ok(valid, name + " " + ajv.errorsText(ajv.errors));
}

function example(dataset, name, schema) {
  const value = read(`examples/${dataset}/${name}.json`);
  validate(schema, value);
  return value;
}

const summaryInput = example("summary", "input", "input");
const summary = example("summary", "response", "time-summary");
const contractInput = example("contracts", "input", "input");
const monthly = example("contracts", "response", "monthly-contracts");
const disconnected = example("summary", "unconnected", "time-summary");
const { connectionId, organizationId, memberId } = monthly.context;
assert.equal(api.components.schemas.ContractEditScope.example, require("node:crypto").createHash("sha256")
  .update(JSON.stringify([connectionId, organizationId, memberId, monthly.month])).digest("hex"));
assert.equal(api.paths["/v1/monthly-contracts"].put.parameters.find(p => p.name === "Contract-Edit-Scope").required, true);
const states = example("contracts", "states", "monthly-contracts");
// A failed read is not zero.
for (const invalid of [{ ...states.unattributed, projectSeconds: 0 }, { ...monthly.unattributed, projects: null }]) {
  assert.equal(ajv.validate("monthly-contracts.schema.json", { ...monthly, unattributed: invalid }), false);
}

const instant = ajv.getSchema("common.schema.json#/$defs/Instant");
const boundaries = read("examples/summary/instant-boundaries.json");
for (const {start, end} of boundaries.oneSecondIntervals) {
  assert.ok(instant(start), start);
  assert.ok(instant(end), end);
  assert.equal(Date.parse(end) - Date.parse(start), 1000);
}
for (const rejected of boundaries.rejectedInstants) assert.equal(instant(rejected), false, rejected);

for (const {case: label, type, value, reason} of read("examples/summary/rejections.json")) {
  const document = type === "Month" ? "common" : "input";
  const valid = ajv.validate(document + ".schema.json#/$defs/" + type, value);
  if (reason === "schema") {
    assert.equal(valid, false, label);
  } else {
    assert.equal(reason, "interval");
    assert.ok(valid, label);
    assert.ok(Date.parse(value.end) <= Date.parse(value.start), label);
  }
}

// The examples have one fixed UTC offset. Intersect each interval with the local day and the snapshot.
const midnight = date => Date.parse(date + "T00:00:00+09:00");
const dayMs = 86_400_000;
function secondsOnDay(entry, day, asOf) {
  const start = Math.max(Date.parse(entry.start), day);
  const recordedEnd = entry.end === null ? asOf : Date.parse(entry.end);
  const end = Math.min(recordedEnd, day + dayMs, asOf);
  return Math.max(0, end - start) / 1000;
}

function breakdown(input, startDate, endDateExclusive) {
  assert.equal(input.context.timeZone, "Asia/Tokyo");
  const rows = [];
  const asOf = Date.parse(input.context.asOf);
  const billableById = new Map();
  for (const entry of input.entries) {
    if (entry.memberId !== input.context.memberId || entry.kind !== "work") continue;
    assert.equal(typeof entry.billable, "boolean", "The totals fixtures specify billability for each work record");
    if (entry.billable) billableById.set(entry.id, entry);
  }
  for (let day = midnight(startDate); day < midnight(endDateExclusive); day += dayMs) {
    const date = new Date(day + 9 * 3600_000).toISOString().slice(0, 10);
    const projects = new Map();
    for (const entry of billableById.values()) {
      const seconds = secondsOnDay(entry, day, asOf);
      if (!seconds) continue;
      const projectId = entry.projectId;
      const memberships = input.projects.filter(p => p.id === projectId && p.from <= date &&
        (p.untilExclusive === null || date < p.untilExclusive));
      const clients = new Set(memberships.map(p => p.clientId));
      const [soleClient] = clients;
      const clientId = clients.size === 1 ? soleClient : null;
      const row = projects.get(projectId) ?? { date, clientId, projectId, seconds: 0 };
      row.seconds += seconds;
      projects.set(projectId, row);
    }
    rows.push(...projects.values());
  }
  return rows;
}

function checkActual(actual, rows) {
  assert.deepEqual(actual, {
    status: "available",
    seconds: rows.reduce((sum, row) => sum + row.seconds, 0),
    breakdown: rows,
  });
}

assert.deepEqual(summary.context, summaryInput.context);
assert.equal(summary.context.asOf, "2025-12-24T21:00:00+09:00");
assert.equal(summary.context.weekStartsOn, "monday");
const periods = [
  ["today", "2025-12-24", "2025-12-25", 8, 2700, "88.9"],
  ["week", "2025-12-22", "2025-12-29", 17, 5400, "27.0"],
  ["month", "2025-12-01", "2026-01-01", 120, 16200, "43.0"],
];
for (const [key, start, end, hours, candidateSeconds, displayPercent] of periods) {
  const period = summary.periods[key];
  assert.equal(period.startDate, start);
  assert.equal(period.endDateExclusive, end);
  checkActual(period.actual, breakdown(summaryInput, start, end));
  const baseline = (midnight(end) - midnight(start)) / dayMs * 9 * 3600;
  assert.equal(period.baselineSeconds, baseline);
  assert.equal(period.actual.seconds, hours * 3600);
  assert.equal((100 * period.actual.seconds / baseline).toFixed(1), displayPercent);
  let total = 0;
  for (let day = midnight(start); day < midnight(end); day += dayMs) {
    for (const candidate of summaryInput.candidates) {
      total += secondsOnDay(candidate, day, Date.parse(summary.context.asOf));
    }
  }
  assert.equal(total, candidateSeconds);
  assert.deepEqual(period.candidates, {status: "available", seconds: total});
}

function forecast(seconds, {minimumSeconds, maximumSeconds}) {
  if (minimumSeconds !== null && seconds < minimumSeconds)
    return {status: "belowMinimum", seconds, differenceSeconds: minimumSeconds - seconds};
  if (maximumSeconds !== null && seconds > maximumSeconds)
    return {status: "aboveMaximum", seconds, differenceSeconds: seconds - maximumSeconds};
  const status = minimumSeconds === null && maximumSeconds === null ? "noLimits" : "within";
  return {status, seconds, differenceSeconds: 0};
}

assert.deepEqual(monthly.context, contractInput.context);
assert.equal(monthly.month, "2025-12");
assert.deepEqual(monthly.clients.map(row => row.contract.clientId), ["a", "b"]);
const rows = breakdown(contractInput, "2025-12-01", "2026-01-01");
for (const result of monthly.clients) {
  const {clientId, minimumSeconds, maximumSeconds} = result.contract;
  const sameContract = item => item.clientId === clientId && item.month === monthly.month;
  assert.deepEqual(result.contract, contractInput.contracts.find(sameContract));
  assert.equal(result.clientName, contractInput.clients.find(client => client.id === clientId).name);
  checkActual(result.actual, rows.filter(row => row.clientId === clientId));
  const actual = result.actual.seconds;
  assert.equal(result.neededToMinimumSeconds, minimumSeconds === null ? null : Math.max(0, minimumSeconds - actual));
  assert.equal(result.remainingToMaximumSeconds, maximumSeconds === null ? null : maximumSeconds - actual);
  const projected = contractInput.forecasts.find(sameContract).seconds;
  assert.deepEqual(result.forecast, forecast(projected, result.contract));
}
assert.deepEqual(monthly.clients.map(row => [row.actual.seconds, row.forecast.seconds]), [[100800, 133200], [57600, 82800]]);

const replayed = contractInput.entries.filter(entry => entry.id === "work-1");
assert.equal(replayed.length, 2);
assert.deepEqual(replayed[0], replayed[1]);
assert.deepEqual(rows.filter(row => row.date === "2025-12-01"), [
  {date: "2025-12-01", clientId: "a", projectId: "dev", seconds: 28800},
]);
const earlier = {...contractInput, context: {...contractInput.context, asOf: "2025-12-24T20:30:00+09:00"}};
assert.equal(contractInput.entries.find(entry => entry.id === "work-10").end, null);
assert.deepEqual(breakdown(earlier, "2025-12-24", "2025-12-25"), [
  {date: "2025-12-24", clientId: "a", projectId: "dev", seconds: 1800},
]);
assert.deepEqual(breakdown(summaryInput, "2025-12-19", "2025-12-20"), [
  {date: "2025-12-19", clientId: null, projectId: "care", seconds: 21600},
  {date: "2025-12-19", clientId: null, projectId: null, seconds: 3600},
]);

const development = summaryInput.projects.find(p => p.id === "dev");
for (const [clientId, expectedClient] of [["a", "a"], ["b", null]]) {
  const overlap = { ...development, clientId, from: "2025-12-24" };
  const input = { ...summaryInput, projects: [overlap, ...summaryInput.projects] };
  validate("input", input);
  assert.deepEqual(breakdown(input, "2025-12-24", "2025-12-25"), [
    { date: "2025-12-24", clientId: expectedClient, projectId: "dev", seconds: 28800 },
  ]);
}

// Missing billing information is representable independently of the confirmed totals above.
const {billable, ...withoutFlag} = contractInput.entries.find(entry => entry.id === "work-4");
assert.equal(billable, true);
const validateEntry = ajv.getSchema("input.schema.json#/$defs/Entry");
assert.ok(validateEntry(withoutFlag));
assert.ok(validateEntry({...withoutFlag, billable: null}));

const idCases = read("examples/contracts/id-boundaries.json");
const validId = ajv.getSchema("common.schema.json#/$defs/Id");
for (const id of idCases.accepted) assert.ok(validId(id));
for (const id of idCases.rejected) assert.equal(validId(id), false);

const update = example("contracts", "update", "contract-update");
const saved = example("contracts", "saved", "contract");
validate("contract-update", {...update, version: Number.MAX_SAFE_INTEGER - 1});
validate("contract", {...saved, version: Number.MAX_SAFE_INTEGER});
const current = monthly.clients[0].contract;
assert.deepEqual(update, {...current, minimumSeconds: 133200});
assert.deepEqual(saved, {...update, version: current.version + 1});
assert.equal(forecast(monthly.clients[0].forecast.seconds, saved).status, "within");
assert.equal(forecast(216000, saved).status, "within");
assert.equal(forecast(0, {...saved, minimumSeconds: null, maximumSeconds: 0}).status, "within");
assert.equal(forecast(0, {...saved, minimumSeconds: null, maximumSeconds: null}).status, "noLimits");

// JSON Schema checks shape. Bound order and optimistic concurrency also need request-time checks.
for (const {case: label, request, status, code} of read("examples/contracts/rejections.json")) {
  let response = {status: 200};
  if (!ajv.validate("contract-update.schema.json", request) ||
      (request.minimumSeconds !== null && request.maximumSeconds !== null && request.minimumSeconds > request.maximumSeconds)) {
    response = {status: 400, code: "invalidInput"};
  } else if (request.version !== saved.version) {
    response = {status: 409, code: "versionConflict"};
  }
  assert.deepEqual(response, {status, code}, label);
  validate("error", {code});
}

for (const period of Object.values(disconnected.periods)) {
  assert.deepEqual(period.candidates, {status: "unconnected", seconds: null});
  checkActual(period.actual, []);
}
assert.equal(states.clients[0].actual.seconds, 0);
assert.deepEqual(states.clients[0].forecast, {status: "preparing", seconds: null, differenceSeconds: null});
assert.deepEqual(states.clients[1].actual, {status: "unavailable", seconds: null, breakdown: null});
assert.deepEqual(states.clients[1].forecast, {status: "unavailable", seconds: null, differenceSeconds: null});
const invalidStates = structuredClone(states);
invalidStates.clients[1].actual.seconds = 0;
assert.equal(ajv.validate("monthly-contracts.schema.json", invalidStates), false);
const invalidRemaining = structuredClone(states);
invalidRemaining.clients[1].remainingToMaximumSeconds = 0;
assert.equal(ajv.validate("monthly-contracts.schema.json", invalidRemaining), false);

// Compile the published JSON values against the HTTP types as literals, preserving status tags.
for (const update of [{ enabled: true }, { enabled: false, version: -1 }, { enabled: true, version: 0, handler: "example" }]) {
  assert.equal(ajv.validate("extension-update.schema.json", update), false);
}

const extensionDirectory = example("extensions", "directory", "extension-directory");
const unavailable = extensionDirectory.extensions.find(item => item.screenGrantsUnavailable);
assert.ok(unavailable);
assert.deepEqual(unavailable.screenMonths, []);
for (const invalid of [{enabled: false}, {screenMonths: ["2025-12"]}, {screenGrantsUnavailable: false}]) {
  assert.equal(ajv.validate("extension-directory.schema.json", {...extensionDirectory, extensions: [{...unavailable, ...invalid}]}), false);
}
const reports = ["available", "workspaces", "empty", "unconnected"].map(name => example("candidates", name, "candidate-report"));
for (const report of reports) {
  for (const device of report.devices) {
    assert.equal(device.lagSeconds, device.latestCapture === null ? null :
      (Date.parse(report.context.asOf) - Date.parse(device.latestCapture)) / 1000);
  }
  for (const period of Object.values(report.periods)) {
    assert.equal(period.seconds, report.status === "unconnected" ? null : period.intervals.reduce((sum, row) =>
      sum + (Date.parse(row.end) - Date.parse(row.start)) / 1000, 0));
  }
}
const [available, , empty, unconnected] = reports;
for (const invalid of [{ ...empty, devices: [] }, { ...unconnected, periods: empty.periods },
  { ...available, devices: [{ ...available.devices[0], eventId: "sample" }] }]) {
  assert.equal(ajv.validate("candidate-report.schema.json", invalid), false);
}

const combined = example("summary", "with-candidates", "time-summary");
assert.deepEqual(combined.context, combined.candidateReport.context);
for (const [key, period] of Object.entries(combined.periods)) {
  assert.equal(period.candidates.seconds, combined.candidateReport.periods[key].seconds);
  assert.equal(combined.candidateReport.periods[key].seconds,
    combined.candidateReport.periods[key].intervals.reduce((total, row) => total + row.seconds, 0));
}
assert.equal(ajv.validate("mail-update.schema.json", {enabled: true, recipient: "other"}), false);
const reportHistory = example("reports", "history", "report-history");
const original = reportHistory.jobs[0].original;
assert.equal(ajv.validate("report-history.schema.json", {jobs: [{...reportHistory.jobs[0], state: "failed", original}]}), false);
assert.equal(ajv.validate("report-request.schema.json", {...read("examples/reports/request.json"), materials: []}), false);
const generated = example("reports", "generation", "report-history");
assert.equal(ajv.validate("report-request.schema.json", {...read("examples/reports/request.json"), method: "ai"}), true);
assert.equal(ajv.validate("report-request.schema.json", {...read("examples/reports/request.json"), method: "other"}), false);
const generationExamples = [["Evidence", "evidence"], ["Standing", "standing"], ["Settings", "settings"], ["AutomaticUpdate", "automatic-update"], ["ProviderUpdate", "provider-update"],
  ["Action", "action"], ["Workspaces", "material-workspaces"], ["Deletion", "material-deletion"], ["Deleted", "material-deleted"]];
for (const [name, file] of generationExamples) {
  const value = read(`examples/reports/${file}.json`);
  assert.ok(ajv.validate("report-generation.schema.json#/$defs/" + name, value), ajv.errorsText());
  assert.equal(ajv.validate("report-generation.schema.json#/$defs/" + name, {...value, extra: true}), false);
}
const save = example("reports", "save", "report-change");
const saveTime = example("reports", "save-time", "report-change");
assert.equal(ajv.validate("report-change.schema.json", {...saveTime, time: {hours: []}}), false);
const approve = example("reports", "approve", "report-change");
const review = example("reports", "review", "report-review");
assert.equal(review.revisions.at(-1).revision, approve.revision);
assert.equal(review.revisions.at(-1).body, save.body);
for (const invalid of [{ ...approve, body: save.body }, { ...save, revision: 0 }, { ...save, body: "  " }]) {
  assert.equal(ajv.validate("report-change.schema.json", invalid), false);
}
const saveTexts = example("reports", "save-texts", "report-change");
const reviewParts = example("reports", "review-parts", "report-review");
const reviewFields = example("reports", "review-fields", "report-review");
for (const { body, division } of [...reviewParts.revisions, ...reviewFields.revisions]) if (division.kind === "parts") assert.equal(division.parts.map(part => part.saved ?? part.text).join(""), body);
const [before, after] = reviewParts.revisions.map(({ division }) => division.parts);
assert.deepEqual(after.filter(part => part.kind === "text").map(part => part.text), saveTexts.texts);
assert.deepEqual(after.filter(part => part.kind === "fixed"), before.filter(part => part.kind === "fixed"));
assert.equal(ajv.validate("report-change.schema.json", { ...saveTexts, body: save.body }), false);
const divided = division => ajv.validate("report-review.schema.json", { ...reviewParts, revisions: [{ ...reviewParts.revisions[0], division }] });
for (const kind of ["whole", "unreadable"]) assert.deepEqual([divided({ kind }), divided({ kind, parts: [] })], [true, false]);
for (const invalid of [undefined, null, { kind: "parts" }, { kind: "parts", parts: null }]) assert.equal(divided(invalid), false);
const withPart = part => divided({ kind: "parts", parts: [part] });
const field = { kind: "text", text: "", label: "欄" };
assert.equal(withPart({ ...field, rule: "書き方", error: "理由", input: { type: "date", max: "2025-12-31" }, collapsed: true }), true);
for (const invalid of [{ ...field, section: true }, { ...field, kind: "fixed", rule: "書き方" }, { ...field, input: { type: "time" } }, { ...field, input: { type: "date", min: "12月" } },
  { ...field, input: { type: "choice", options: [] } }]) assert.equal(withPart(invalid), false);
const reconciliation = example("registration", "reconciliation", "registration-review");
assert.equal(ajv.validate("registration-review.schema.json", { ...reconciliation, options: read("examples/registration/review.json").options }), false);
const samples = [
  ["RegistrationStatus", example("registration", "status", "registration-status")],
  ["RegistrationReview", example("registration", "review", "registration-review")],
  ["RegistrationReview", reconciliation],
  ["RegistrationConfirmation", example("registration", "confirmation", "registration-confirmation")],
  ["RegistrationReceipt", example("registration", "receipt", "registration-receipt")],
  ["ReportChange", save], ["ReportChange", saveTime], ["ReportChange", approve], ["ReportReview", review], ["ReportChange", saveTexts], ["ReportReview", reviewParts], ["ReportReview", reviewFields],
  ["TimeSummary", combined],
  ...reports.map(report => ["CandidateReport", report]),
  ["ReportRequest", example("reports", "request", "report-request")],
  ["ReportReceipt", example("reports", "receipt", "report-receipt")],
  ["ReportHistory", reportHistory], ["ReportHistory", generated],
  ["MailPreferences", example("mail", "preferences", "mail-preferences")],
  ["MailUpdate", example("mail", "update", "mail-update")],
  ["ExtensionDirectory", extensionDirectory],
  ["ExtensionDirectory", example("extensions", "empty", "extension-directory")],
  ["ExtensionUpdate", example("extensions", "update", "extension-update")],
  ["ExtensionResult", example("extensions", "result", "extension-result")],
  ["ExtensionResult", example("extensions", "queued", "extension-result")],
  ["ConnectionSettings", example("settings", "response", "settings")],
  ["ConnectionSettings", example("settings", "unconnected", "settings")],
  ["ConnectionUpdate", example("settings", "update", "connection-update")],
  ["ProjectDirectory", example("projects", "directory", "project-directory")],
  ["ProjectDirectory", example("projects", "unconfirmed-months", "project-directory")],
  ["MonthlyContracts", example("contracts", "weekday-forecast", "monthly-contracts")],
  ["MonthlyContracts", example("contracts", "project-weekdays", "monthly-contracts")],
  ["ProjectChange", example("projects", "change", "project-change")],
  ["TimeSummary", summary], ["TimeSummary", disconnected], ["MonthlyContracts", monthly],
  ["MonthlyContracts", states], ["MonthlyContractUpdate", update], ["MonthlyContract", saved],
];
for (const name of ["Settings", "Change", "Request", "Reply", "Summary", "Forecast"]) {
  const fixture = read("examples/mcp/" + name.toLowerCase() + ".json");
  const validateMcp = ajv.getSchema("mcp.schema.json#/$defs/" + name);
  assert.ok(validateMcp(fixture), ajv.errorsText(validateMcp.errors));
  samples.push(["Mcp" + name, fixture]);
}
for (const [name, file] of [["Directory", "directory"], ["Pairing", "pairing"], ["Workspaces", "workspaces"],
  ["WorkspaceChoice", "workspace-update"], ["WorkspaceChoice", "workspace-saved"]]) {
  const fixture = read(`examples/devices/${file}.json`);
  const check = ajv.getSchema("devices.schema.json#/$defs/" + name);
  assert.ok(check(fixture), ajv.errorsText(check.errors));
  assert.equal(check({ ...fixture, credential: "example" }), false);
  samples.push(["Device" + name, fixture]);
}
const pairingRequest = ajv.getSchema("devices.schema.json#/$defs/PairingRequest");
for (const request of [{}, { deviceId: "demo-device" }]) assert.ok(pairingRequest(request));
assert.equal(pairingRequest({ deviceId: null }), false);
const rename = ajv.getSchema("devices.schema.json#/$defs/Rename");
assert.ok(rename({ name: "机のPC" }));
for (const name of ["", "  ", "PC\n", "あ".repeat(61)]) assert.equal(rename({ name }), false);
const mcpSummary = read("examples/mcp/summary.json");
const checkMcpSummary = ajv.getSchema("mcp.schema.json#/$defs/Summary");
for (const status of ["unattributed", "unavailable", "unconnected"]) {
  const candidates = { status, seconds: null };
  const scoped = { ...mcpSummary, candidates };
  assert.ok(checkMcpSummary(scoped));
  samples.push(["McpSummary", scoped]);
  assert.equal(checkMcpSummary({ ...scoped, candidates: { status, seconds: 0 } }), false);
}
assert.equal(ajv.getSchema("mcp.schema.json#/$defs/Summary")({
  ...read("examples/mcp/summary.json"), clientName: "B社",
}), false);
const typeChecks = samples.map(([name, value]) =>
  `(${JSON.stringify(value)}) satisfies components["schemas"]["${name}"];`);
fs.writeFileSync(process.argv[2], [
  'import type { components } from "./api";', ...typeChecks,
].join("\n"));

console.log("Schema and fixture checks passed for periods, candidates, monthly contracts, updates and failure states.");
