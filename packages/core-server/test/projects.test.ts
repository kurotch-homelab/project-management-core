import assert from "node:assert/strict";
import test from "node:test";
import { attributeProjectDays, attributeScopedDays, createProjectDemo, createProjectRoutes,
  projectDirectory, readScopedMemberships, type ProjectChange, type ProjectScope } from "../projects/index.ts";
import { billableTimeByDay, summaryCalendar, summarizeBillableTime, type TimeContext, type TimeEntry } from "@project-management/domain/time";
import { loadDemoInputs } from "../summary/demo.ts";
import { summaryRoutes } from "../summary/routes.ts";
import expected from "../../../spec/v1/examples/projects/directory.json" with { type: "json" };
import change from "../../../spec/v1/examples/projects/change.json" with { type: "json" };
import summary from "../../../spec/v1/examples/summary/input.json" with { type: "json" };

function fixture() {
  const session = createProjectDemo();
  const app = createProjectRoutes(async () => session);
  const save = (value: unknown) => app.request("/", {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
  });
  return { session, app, save };
}

test("bulk preview reports the first billable local date per past month before the first confirmed period", async () => {
  const { session, app } = fixture();
  session.asOf = "2026-01-01T00:00:00Z";
  const entry: TimeEntry = { id: "sample", projectId: "new", memberId: session.scope.memberId, kind: "work",
    billable: true, start: "2025-11-30T14:59:59Z", end: "2025-11-30T15:00:01Z" };
  const earlier = { ...entry, start: "2025-10-01T00:00:00Z", end: "2025-10-02T00:00:00Z" };
  session.entries = [entry, { ...entry, id: "running", start: "2025-12-31T00:00:00Z", end: null },
    { ...earlier, id: "rest", kind: "break" }, { ...earlier, id: "free", billable: false },
    { ...earlier, id: "before", projectId: "dev" }, { ...earlier, id: "confirmed", projectId: "dev", start: "2025-11-02T00:00:00Z", end: "2025-11-03T00:00:00Z" },
    // The first period of care begins on December 1 in local time.
    { ...earlier, id: "edge", projectId: "care", start: "2025-11-30T14:00:00Z", end: "2025-11-30T16:00:00Z" }, { ...earlier, id: "other", memberId: "other" }];
  const preview = await (await app.request("/?include=unconfirmedMonths")).json();
  assert.deepEqual(preview.unconfirmedMonths, [{ projectId: "new", firstDates: ["2025-11-30", "2025-12-01"] },
    { projectId: "dev", firstDates: ["2025-10-01"] }, { projectId: "care", firstDates: ["2025-11-30"] }]);
  assert.ok(!("unconfirmedMonths" in await (await app.request("/")).json()));
});

test("an earlier start with the same client fills only the days before it", async () => {
  const { session, save } = fixture();
  const { sources } = await loadDemoInputs(new URL("../../../spec/v1/examples/", import.meta.url));
  const { memberId, organizationId, connectionId, timeZone } = sources.context;
  const scope = { memberId, organizationId, connectionId, userId: session.scope.userId };
  const put = (projectId: string, from: string, clientId: string, version: number) => save({ scope, projectId, from, clientId, version });
  assert.equal((await put("new", "2025-12-22", "a", 0)).status, 204);
  assert.equal((await put("new", "2025-12-23", "b", 1)).status, 204);
  const day = (date: string): TimeEntry => ({ id: date, projectId: "new", memberId, kind: "work", billable: true,
    start: date + "T01:00:00Z", end: date + "T02:00:00Z" });
  const entries = ["2025-10-31", "2025-11-14", "2025-12-15", "2025-12-22", "2025-12-23"].map(day);
  const api = summaryRoutes({ ...sources, readForecast: undefined,
    async readRecords() { return { entries, projects: await readScopedMemberships(session, { scope, timeZone }) }; },
  }, { read: async () => null, save: async () => { throw new Error("Unexpected write"); } });
  async function month(value: string) {
    const { clients } = await (await api.request("/monthly-contracts?month=" + value)).json();
    return clients.map((client: { actual: { seconds: number } }) => client.actual.seconds / 3600);
  }
  assert.deepEqual(await month("2025-12"), [1, 1]);
  assert.deepEqual(await month("2025-11"), [0, 0]);
  const { periods } = (await projectDirectory(session)).projects[2];

  assert.equal((await put("new", "2025-11-01", "a", 2)).status, 204);
  const moved = (await projectDirectory(session)).projects[2].periods;
  assert.deepEqual(moved, [{ from: "2025-11-01", untilExclusive: "2025-12-22", clientId: "a" }, ...periods]);
  // The hour of December 15 moves into the first client. The next client keeps its own, and nothing is counted twice.
  assert.deepEqual(await month("2025-12"), [2, 1]);
  assert.deepEqual(await month("2025-11"), [1, 0]);
  assert.deepEqual(await month("2025-10"), [0, 0]);
  // Repeating it is refused, because that day already has the client.
  assert.equal((await put("new", "2025-11-01", "a", 3)).status, 400);
});

test("a forecast from earlier months is the same before and after the start moves", async () => {
  const { session, save } = fixture();
  session.asOf = "2026-01-01T03:00:00Z";
  const { sources } = await loadDemoInputs(new URL("../../../spec/v1/examples/", import.meta.url));
  const { memberId, organizationId, connectionId, timeZone } = sources.context;
  const scope = { memberId, organizationId, connectionId, userId: session.scope.userId };
  assert.equal((await save({ scope, projectId: "new", from: "2026-01-01", clientId: "a", version: 0 })).status, 204);
  const entries = Array.from({ length: 31 }, (_, index) => "2025-12-" + String(index + 1).padStart(2, "0")).map((date): TimeEntry =>
    ({ id: date, projectId: "new", memberId, kind: "work", billable: true, start: date + "T00:00:00Z", end: date + "T01:00:01Z" }));
  const api = summaryRoutes({ ...sources, context: { ...sources.context, asOf: session.asOf }, readForecast: undefined,
    async readRecords() { return { entries, projects: (await readScopedMemberships(session, { scope, timeZone })).filter(p => p.id === "new") }; },
  }, { read: async () => null, save: async () => { throw new Error("Unexpected write"); } });
  const read = async (month: string) => (await (await api.request("/monthly-contracts?month=" + month)).json()).clients[0];
  const before = await read("2026-01");
  assert.equal(before.forecast.seconds, 31 * 3601);
  assert.equal((await read("2025-12")).actual.seconds, 0);
  assert.equal((await save({ scope, projectId: "new", from: "2025-12-01", clientId: "a", version: 1 })).status, 204);
  assert.deepEqual(await read("2026-01"), before);
  assert.equal((await read("2025-12")).actual.seconds, 31 * 3601);
});

test("imports and renames by ID without confirming a new affiliation", async () => {
  const { session, app, save } = fixture();
  assert.deepEqual(await (await app.request("/")).json(), expected);
  const [dev, , other] = session.catalog.projects;
  assert.equal(dev.name, other.name);
  dev.name = "開発・改名";
  session.catalog.clients[0].name = "B社";
  const reimport = await projectDirectory(session);
  assert.equal(reimport.projects[0].name, dev.name);
  assert.equal(reimport.projects[0].observedClientId, "b");
  assert.deepEqual(reimport.projects[0].periods, expected.projects[0].periods);
  assert.equal(reimport.projects[2].periods.length, 0);
  assert.deepEqual(reimport.clients.map(c => [c.name, c.id]), [["B社", "a"], ["B社", "b"]]);
  assert.equal((await save({ ...change, projectId: other.id, clientId: "a", version: 0 })).status, 204);
  const after = await projectDirectory(session);
  assert.deepEqual(after.projects[2].periods, [{ from: change.from, untilExclusive: null, clientId: "a" }]);
  assert.deepEqual(after.projects[0].periods, reimport.projects[0].periods);
});

test("a backdated correction preserves subsequent change points and concurrent versions", async () => {
  const { session, save } = fixture();
  assert.equal((await save(change)).status, 204);
  assert.equal((await save(change)).status, 409);
  assert.equal((await save({ ...change, from: "2025-12-10", version: 2, clientId: null })).status, 204);
  const { projects } = await projectDirectory(session);
  assert.deepEqual(projects[0].periods, [
    { from: "2025-11-01", untilExclusive: "2025-12-10", clientId: "a" },
    { from: "2025-12-10", untilExclusive: "2025-12-20", clientId: null },
    { from: "2025-12-20", untilExclusive: null, clientId: "b" },
  ]);
  const sameDay = { ...change, clientId: "a", version: 3 };
  assert.deepEqual((await Promise.all([save(sameDay), save(sameDay)])).map(r => r.status).sort(), [204, 409]);
  assert.equal((await projectDirectory(session)).projects[0].periods.length, 3);
});

test("a stale project version takes precedence when the draft client was removed", async () => {
  const { session, save } = fixture();
  session.catalog.clients.push({ id: "c", name: "C社", archived: false });
  const draft = { ...change, from: "2027-07-11", clientId: "c" };
  assert.equal((await save(change)).status, 204);
  session.catalog.clients = session.catalog.clients.filter(client => client.id !== "c");
  const before = await projectDirectory(session);
  const stale = await save(draft);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { code: "versionConflict" });
  const current = await save({ ...draft, version: 2 });
  assert.equal(current.status, 400);
  assert.deepEqual(await current.json(), { code: "invalidInput" });
  assert.deepEqual(await projectDirectory(session), before);
});

test("the same local day keeps unassigned 1h and unknown 6h, with no client allocation", async () => {
  const { session, save } = fixture();
  const date = "2025-12-19";
  const context = { ...summary.context, asOf: date + "T23:59:59+09:00" } as TimeContext;
  const entries = summary.entries as TimeEntry[];
  const rows = billableTimeByDay(context, entries, summaryCalendar(context).today);
  const read = () => attributeScopedDays(session, { scope: session.scope, timeZone: session.timeZone, rows });
  const expectedRows = [
    { date, projectId: "care", clientId: null, seconds: 21600 },
    { date, projectId: null, clientId: null, seconds: 3600 },
  ];
  assert.deepEqual(await read(), expectedRows);
  const total = (await read()).reduce((seconds, row) => seconds + row.seconds, 0);
  assert.equal(total, 25200);
  assert.equal(total, summarizeBillableTime(context, entries).today.actualSeconds);
  session.catalog.projects[1].clientId = "b";
  assert.deepEqual(await read(), expectedRows);
  assert.equal((await save({ ...change, projectId: "care", from: "2025-12-20" })).status, 204);
  assert.deepEqual(await read(), expectedRows);
  session.catalog.projects.splice(1, 1);
  const days = await attributeScopedDays(session, { scope: session.scope, timeZone: session.timeZone,
    rows: ["2025-12-17", "2025-12-18", "2025-12-20"].map(date => ({ date, seconds: 1, projectId: "care" })) });
  assert.deepEqual(days.map(row => row.clientId), ["a", null, "b"]);
});

test("the summary route attributes billable work to a confirmed change from its local effective day", async () => {
  const { session, save } = fixture();
  const { sources } = await loadDemoInputs(new URL("../../../spec/v1/examples/", import.meta.url));
  const { memberId, organizationId, connectionId, timeZone } = sources.context;
  const scope = { memberId, organizationId, connectionId, userId: session.scope.userId };
  const api = summaryRoutes({
    ...sources,
    async readRecords(dataset) {
      const { entries } = await sources.readRecords(dataset);
      return { entries, projects: await readScopedMemberships(session, { scope, timeZone }) };
    },
  }, { read: async () => null, save: async () => { throw new Error("Unexpected write"); } });
  async function readMonth() {
    const response = await api.request("/time-summary");
    assert.equal(response.status, 200);
    return (await response.json()).periods.month;
  }
  const before = await readMonth();
  const day = (row: { date: string }) => row.date === "2025-12-19";
  assert.deepEqual(before.actual.breakdown.filter(day), [
    { date: "2025-12-19", projectId: "care", clientId: null, seconds: 21600 },
    { date: "2025-12-19", projectId: null, clientId: null, seconds: 3600 },
  ]);
  assert.equal((await save({ ...change, projectId: "care", from: "2025-12-19" })).status, 204);
  const after = await readMonth();
  assert.equal(after.actual.seconds, before.actual.seconds);
  assert.deepEqual(after.candidates, before.candidates);
  assert.deepEqual(after.actual.breakdown.filter(day), [
    { date: "2025-12-19", projectId: "care", clientId: "b", seconds: 21600 },
    { date: "2025-12-19", projectId: null, clientId: null, seconds: 3600 },
  ]);

  const history = await session.store.list(scope);
  session.store.list = async () => [...history, history[0]];
  await assert.rejects(projectDirectory(session), /Invalid saved project history/);
  await assert.rejects(readScopedMemberships(session, { scope, timeZone }), /Invalid saved project history/);
});

test("rejects overlapping or invalid periods and merges split seconds by original project", () => {
  const project = { id: "p", clientId: "a", from: "2025-02-01", untilExclusive: "2025-02-27" };
  const row = { date: "2025-02-26", projectId: "p", seconds: 1 };
  assert.throws(() => attributeProjectDays([project, { ...project, from: row.date }], [row]), /Overlapping/);
  assert.throws(() => attributeProjectDays([{ ...project, untilExclusive: project.from }], [row]));
  assert.throws(() => attributeProjectDays([project], [{ ...row, date: "2025-02-30" }]));
  assert.deepEqual(attributeProjectDays([project], [row, row]), [{ ...row, clientId: "a", seconds: 2 }]);
});

test("scope comes from the authenticated request and the same source as the catalog", async () => {
  for (const key of Object.keys(change.scope) as (keyof ProjectScope)[]) {
    const { session, app, save } = fixture();
    const scope = { ...session.scope, [key]: "different" };
    assert.equal((await save({ ...change, scope })).status, 409);
    await assert.rejects(attributeScopedDays(session, { scope, timeZone: session.timeZone, rows: [] }));
    session.catalog[key] = "different";
    assert.equal((await app.request("/")).status, 503);
    assert.equal((await save(change)).status, 503);
  }
  assert.equal((await createProjectRoutes().request("/")).status, 503);
});

test("invalid effective dates, IDs, no-ops and versions never change the stored history", async () => {
  const { session, save } = fixture();
  for (const patch of [{ from: "2025-02-30" }, { from: "2025-01-01T00:00:00Z" },
    { clientId: "missing" }, { clientId: "a" }, { projectId: "unlisted" }, { version: Number.MAX_SAFE_INTEGER },
    { version: -1 }, { clientId: "x\0y" }, { extra: true }]) {
    assert.equal((await save({ ...change, ...patch })).status, 400);
  }
  const incomplete: Partial<ProjectChange> = { ...change };
  delete incomplete.from;
  assert.equal((await save(incomplete)).status, 400);
  assert.deepEqual(await projectDirectory(session), expected);
});

test("project dates use the aggregation time zone at the four-digit year boundary", async () => {
  const session = createProjectDemo();
  session.asOf = "0000-01-01T00:30:00+01:00";
  session.timeZone = "+01:00";
  assert.equal((await projectDirectory(session)).localDate, "0000-01-01");
  session.timeZone = "UTC";
  await assert.rejects(projectDirectory(session), RangeError);
});
