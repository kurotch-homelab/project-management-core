import { Temporal } from "@js-temporal/polyfill";
import { HTTPException } from "hono/http-exception";
import { Hono, type Context } from "hono";
import { readSolidtimeCatalog } from "../solidtime/index.ts";
import type { TimeEntry } from "@project-management/domain/time";
import {
  attributeProjectDays, checkChange, ProjectError, sameScope, validDate, validId, validScope, timeline,
  type ProjectScope, type ProjectStore, type SavedHistory,
} from "./history.ts";

export * from "./history.ts";
export { createProjectDemo } from "./demo.ts";
export { createProjectHistoryStore } from "./postgres.ts";

/** The connection identifier comes from the same trusted configuration as its URL and token. */
export async function readProjectCatalog(connection: Parameters<typeof readSolidtimeCatalog>[0] & { connectionId: string }) {
  return { connectionId: connection.connectionId, ...await readSolidtimeCatalog(connection) };
}

export interface ProjectSession {
  scope: ProjectScope;
  catalog: Awaited<ReturnType<typeof readProjectCatalog>>;
  store: ProjectStore;
  asOf: string;
  timeZone: string;
  access?: { stamp: string; check(): void };
  entries?: readonly TimeEntry[];
}

function checkSource({ scope, catalog }: ProjectSession) {
  if (!validScope(scope) || !sameScope(scope, catalog)) throw new Error("Project source identity mismatch");
}

async function listHistories({ store, scope }: ProjectSession) {
  const byProject = new Map<string, SavedHistory>();
  for (const history of await store.list(scope)) {
    if (!validId(history.projectId) || byProject.has(history.projectId)) throw new Error("Invalid saved project history");
    byProject.set(history.projectId, history);
  }
  return byProject;
}

/** Supply only confirmed memberships to a summary source in the same identity and local time zone. */
export async function readScopedMemberships(session: ProjectSession, input: { scope: ProjectScope; timeZone: string }) {
  checkSource(session);
  if (!validScope(input.scope) || !sameScope(session.scope, input.scope) || session.timeZone !== input.timeZone) {
    throw new Error("Project time source mismatch");
  }
  const histories = await listHistories(session);
  return [...histories.values()].flatMap(({ projectId, changes }) => timeline(changes).flatMap(period =>
    period.clientId === null ? [] : [{ ...period, id: projectId, clientId: period.clientId }]));
}

/** The aggregation supplies billable seconds split at local midnight in the same trusted scope and zone. */
export async function attributeScopedDays(session: ProjectSession, input: {
  scope: ProjectScope; timeZone: string; rows: Parameters<typeof attributeProjectDays>[1];
}) {
  return attributeProjectDays(await readScopedMemberships(session, input), input.rows);
}

export async function projectDirectory(session: ProjectSession) {
  const { scope, catalog, asOf, timeZone } = session;
  checkSource(session);
  const localDate = Temporal.Instant.from(asOf).toZonedDateTimeISO(timeZone).toPlainDate().toString();
  if (!validDate(localDate)) throw new RangeError("Local date outside the supported range");
  const histories = await listHistories(session);
  const projects = catalog.projects.map(({ id, name, archived, clientId, defaultBillable }) => {
    const history = histories.get(id);
    return { id, name, archived, observedClientId: clientId, defaultBillable,
      version: history?.version ?? 0, periods: timeline(history?.changes ?? {}) };
  });
  return { scope, localDate, timeZone, clients: catalog.clients, projects };
}

export type ProjectDirectory = Awaited<ReturnType<typeof projectDirectory>>;

/**
 * Billable time before the first period of a project, or all of it without one. The first local date in each
 * past month suffices for any chosen effective date.
 */
function unconfirmedMonths(session: ProjectSession, directory: ProjectDirectory) {
  const localStart = (date: string) => Temporal.PlainDate.from(date).toZonedDateTime(session.timeZone).toInstant();
  const thisMonth = localStart(directory.localDate.slice(0, 8) + "01");
  const cutoffs = new Map(directory.projects.map(({ id, periods: [first] }) => {
    const begins = first && localStart(first.from);
    return [id, begins && Temporal.Instant.compare(begins, thisMonth) < 0 ? begins : thisMonth];
  }));
  const firstDays = new Map<string, Map<string, string>>();
  for (const entry of session.entries ?? []) {
    const cutoff = entry.projectId && cutoffs.get(entry.projectId);
    if (!entry.projectId || !cutoff || entry.memberId !== session.scope.memberId ||
        entry.kind !== "work" || entry.billable !== true) continue;
    const start = Temporal.Instant.from(entry.start);
    const stop = Temporal.Instant.from(entry.end ?? session.asOf);
    const end = Temporal.Instant.compare(stop, cutoff) < 0 ? stop : cutoff;
    if (Temporal.Instant.compare(start, end) >= 0) continue;
    const last = end.subtract({ nanoseconds: 1 }).toZonedDateTimeISO(session.timeZone).toPlainDate();
    let date = start.toZonedDateTimeISO(session.timeZone).toPlainDate();
    const months = firstDays.get(entry.projectId) ?? new Map<string, string>();
    firstDays.set(entry.projectId, months);
    while (Temporal.PlainDate.compare(date, last) <= 0) {
      const first = date.toString(), month = first.slice(0, 7);
      if (!months.has(month) || first < months.get(month)!) months.set(month, first);
      date = date.with({ day: 1 }).add({ months: 1 });
    }
  }
  return [...firstDays].map(([projectId, months]) => ({ projectId, firstDates: [...months.values()].sort() }));
}

/** Resolve the trusted session anew for each request. An unconfigured hub can still start. */
export function createProjectRoutes(resolve?: (request: Request, context: Context) => Promise<ProjectSession | null>) {
  const app = new Hono();
  app.on(["GET", "PUT"], "/", async c => {
    c.header("Cache-Control", "no-store");
    try {
      const session = await resolve?.(c.req.raw, c);
      if (!session) return c.json({ code: "unconnected" }, 503);
      const directory = await projectDirectory(session);
      session.access?.check();
      if (c.req.method !== "PUT") {
        if (session.access) c.header("Project-View-Scope", session.access.stamp);
        if (c.req.query("include") === "unconfirmedMonths" && session.entries) {
          return c.json({ ...directory, unconfirmedMonths: unconfirmedMonths(session, directory) });
        }
        return c.json(directory);
      }
      const viewScope = c.req.header("Project-View-Scope");
      if (viewScope && viewScope !== session.access?.stamp) throw new ProjectError("versionConflict");
      const input: unknown = await c.req.json().catch(() => null);
      checkChange(session.scope, input);
      const project = directory.projects.find(p => p.id === input.projectId);
      if (!project) throw new ProjectError("invalidInput");
      if (project.version !== input.version) throw new ProjectError("versionConflict");
      if (input.clientId !== null && !directory.clients.some(client => client.id === input.clientId)) {
        throw new ProjectError("invalidInput");
      }
      const before = project.periods.find(p => p.from <= input.from &&
        (p.untilExclusive === null || input.from < p.untilExclusive));
      if ((before?.clientId ?? null) === input.clientId) throw new ProjectError("invalidInput");
      session.access?.check();
      await session.store.confirm(session.scope, input, session.access?.check);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof HTTPException) return error.getResponse();
      if (error instanceof ProjectError) return c.json({ code: error.code }, error.code === "invalidInput" ? 400 : 409);
      return c.json({ code: "unavailable" }, 503);
    }
  });
  return app;
}
