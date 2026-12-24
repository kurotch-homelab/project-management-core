import { Temporal } from "@js-temporal/polyfill";
import { Hono } from "hono";
import { readSolidtime } from "../solidtime/index.ts";
import {
  attributeProjectDays, checkChange, ProjectError, sameScope, validDate, validScope, timeline,
  type ProjectScope, type ProjectStore,
} from "./history.ts";

export * from "./history.ts";
export { createProjectDemo } from "./demo.ts";
export { createProjectHistoryStore } from "./postgres.ts";

type Snapshot = Pick<Awaited<ReturnType<typeof readSolidtime>>,
  "organizationId" | "userId" | "memberId" | "clients" | "projects"> & { connectionId: string };

/** The connection identifier comes from the same trusted configuration as its URL and token. */
export async function readProjectCatalog(connection: Parameters<typeof readSolidtime>[0] & { connectionId: string }) {
  const { clients, projects, userId, memberId, organizationId } = await readSolidtime(connection);
  return { connectionId: connection.connectionId, clients, projects, userId, memberId, organizationId };
}

export interface ProjectSession {
  scope: ProjectScope;
  catalog: Snapshot;
  store: ProjectStore;
  asOf: string;
  timeZone: string;
}

function checkSource({ scope, catalog }: ProjectSession) {
  if (!validScope(scope) || !sameScope(scope, catalog)) throw new Error("Project source identity mismatch");
}

/** The aggregation supplies billable seconds split at local midnight in the same trusted scope and zone. */
export async function attributeScopedDays(session: ProjectSession, input: {
  scope: ProjectScope; timeZone: string; rows: Parameters<typeof attributeProjectDays>[1];
}) {
  checkSource(session);
  if (!validScope(input.scope) || !sameScope(session.scope, input.scope) || session.timeZone !== input.timeZone) {
    throw new Error("Project time source mismatch");
  }
  const histories = await session.store.list(session.scope);
  const periods = histories.flatMap(({ projectId, changes }) => timeline(changes).flatMap(period =>
    period.clientId === null ? [] : [{ ...period, id: projectId, clientId: period.clientId }]));
  return attributeProjectDays(periods, input.rows);
}

export async function projectDirectory(session: ProjectSession) {
  const { scope, catalog, store, asOf, timeZone } = session;
  checkSource(session);
  const localDate = Temporal.Instant.from(asOf).toZonedDateTimeISO(timeZone).toPlainDate().toString();
  if (!validDate(localDate)) throw new RangeError("Local date outside the supported range");
  const histories = new Map((await store.list(scope)).map(history => [history.projectId, history]));
  const projects = catalog.projects.map(({ id, name, archived, clientId, defaultBillable }) => {
    const history = histories.get(id);
    return { id, name, archived, observedClientId: clientId, defaultBillable,
      version: history?.version ?? 0, periods: timeline(history?.changes ?? {}) };
  });
  return { scope, localDate, timeZone, clients: catalog.clients, projects };
}

export type ProjectDirectory = Awaited<ReturnType<typeof projectDirectory>>;

/** Resolve the trusted session anew for each request. An unconfigured hub can still start. */
export function createProjectRoutes(resolve?: (request: Request) => Promise<ProjectSession | null>) {
  const app = new Hono();
  app.on(["GET", "PUT"], "/", async c => {
    c.header("Cache-Control", "no-store");
    try {
      const session = await resolve?.(c.req.raw);
      if (!session) return c.json({ code: "unconnected" }, 503);
      const directory = await projectDirectory(session);
      if (c.req.method !== "PUT") return c.json(directory);
      const input: unknown = await c.req.json().catch(() => null);
      checkChange(session.scope, input);
      const project = directory.projects.find(p => p.id === input.projectId);
      if (!project || (input.clientId !== null && !directory.clients.some(client => client.id === input.clientId))) {
        throw new ProjectError("invalidInput");
      }
      if (project.version !== input.version) throw new ProjectError("versionConflict");
      const before = project.periods.find(p => p.from <= input.from &&
        (p.untilExclusive === null || input.from < p.untilExclusive));
      if ((before?.clientId ?? null) === input.clientId) throw new ProjectError("invalidInput");
      await session.store.confirm(session.scope, input);
      return c.body(null, 204);
    } catch (error) {
      if (error instanceof ProjectError) return c.json({ code: error.code }, error.code === "invalidInput" ? 400 : 409);
      return c.json({ code: "unavailable" }, 503);
    }
  });
  return app;
}
