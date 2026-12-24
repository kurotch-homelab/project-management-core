import assert from "node:assert/strict";
import test from "node:test";
import { attributeProjectDays, attributeScopedDays, createProjectDemo, createProjectRoutes,
  projectDirectory, type ProjectChange, type ProjectScope } from "../projects/index.ts";
import { summarizeBillableTime, type TimeContext, type TimeEntry } from "../../domain/time/index.ts";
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

test("the same local day keeps unassigned 1h and unknown 6h, with no client allocation", async () => {
  const { session, save } = fixture();
  const date = "2025-12-19";
  const context = { ...summary.context, asOf: date + "T23:59:59+09:00" } as TimeContext;
  const entries = summary.entries as TimeEntry[];
  const rows = [...new Set(entries.map(e => e.projectId))].flatMap(projectId => {
    const { today } = summarizeBillableTime(context, entries.filter(e => e.projectId === projectId));
    return today.actualSeconds ? [{ date: today.startDate, projectId, seconds: today.actualSeconds }] : [];
  });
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
