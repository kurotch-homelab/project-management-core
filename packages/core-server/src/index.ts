import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { Pool, type PoolClient } from "pg";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { summaryRoutes, type ContractStore } from "../summary/routes.ts";
import { createProjectHistoryStore, createProjectRoutes, readProjectCatalog, readScopedMemberships, type ProjectSession } from "../projects/index.ts";
import { listProjectHistories } from "../projects/postgres.ts";
import { connectionSettings, SelectionConflict } from "../auth/connection.ts";
import { openSolidtimeRead } from "../solidtime/index.ts";
import { reportRoutes } from "../reports/routes.ts";
import { reportStore } from "../reports/postgres.ts";
import { extensionRoutes } from "../extensions/routes.ts";
import { extensionStore } from "../extensions/postgres.ts";
import type { ExtensionConfiguration } from "../extensions/registry.ts";
import { mcpRoutes, permissionRoutes } from "../mcp/routes.ts";
import { digest, permissions } from "../mcp/store.ts";
import { ownerAccess } from "../auth/owner.ts";
import { receiveDeviceEvents } from "../sync/routes.ts";

export type { AllowedClient as McpAllowedClient, Change as McpChange, Connection as McpConnection } from "../mcp/store.ts";
export type { ExtensionDirectory } from "../extensions/routes.ts";
export type { ReportConfiguration, ReportInput } from "../reports/materials.ts";
export type { ReportJob } from "../reports/postgres.ts";
export type { ExtensionConfiguration, ExtensionScope, InstalledExtension } from "../extensions/registry.ts";

// Shared by the ordinary server and the explicitly selected, synthetic demo process.
export function publicApp() {
  const app = new Hono();
  app.get("/api/health", c => c.text("ok"));
  return app;
}

export function createApp(env: NodeJS.ProcessEnv = {}, store?: ContractStore, extensions?: ExtensionConfiguration) {
  const app = publicApp();
  const owner = ownerAccess(env);
  const { OIDC_ISSUER: issuer, OIDC_OWNER_SUBJECT: subject } = env;
  const settings = connectionSettings(env);
  const pool = env.CONTRACT_DATABASE_URL ? new Pool({ connectionString: env.CONTRACT_DATABASE_URL }) : null;
  if (!store && pool) store = createMonthlyContractStore(pool);
  const historyStore = pool && createProjectHistoryStore(pool);
  function projectSession(catalog: ProjectSession["catalog"], reader?: PoolClient): ProjectSession {
    if (!historyStore) throw new Error("Project storage unavailable");
    const { connectionId, organizationId, userId, memberId } = catalog;
    const store = reader ? { ...historyStore, list: (scope: ProjectSession["scope"]) => listProjectHistories(reader, scope) } : historyStore;
    return { catalog, scope: { connectionId, organizationId, userId, memberId }, store,
      timeZone: "Asia/Tokyo", asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
  }
  const privateHeaders: MiddlewareHandler = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  };
  app.use("/auth/*", privateHeaders);
  app.use("/v1/*", privateHeaders);
  owner.register(app);
  app.post("/v1/device-events", receiveDeviceEvents(pool));
  app.use("/v1/*", owner.guard);

  function settingsResponse(c: Context, { revision, selection }: Awaited<ReturnType<typeof settings.status>>) {
    const tag = owner.sessionTag(c);
    if (!tag) return c.body(null, 401);
    c.header("ETag", `"${tag}.${revision}"`);
    return c.json(selection);
  }
  app.get("/v1/settings", async c => {
    try {
      return settingsResponse(c, await settings.status());
    } catch {
      return c.body(null, 503);
    }
  });
  app.put("/v1/settings", bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const value: unknown = await c.req.json().catch(() => undefined);
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("organizationId" in value) ||
        (value.organizationId !== null && typeof value.organizationId !== "string")) return c.body(null, 400);
    try {
      const result = await settings.update(value.organizationId, () => Boolean(owner.sessionTag(c)));
      return result ? settingsResponse(c, result) : c.body(null, 400);
    } catch (error) {
      if (!owner.sessionTag(c)) return c.body(null, 401);
      if (error instanceof SelectionConflict) return c.body(null, 409);
      return c.body(null, 503);
    }
  });
  function requestScope(c: Context) {
    const revision = settings.revision();
    const tag = owner.sessionTag(c);
    return {
      stamp: `${tag}.${revision}`,
      check() {
        if (!owner.sessionTag(c)) throw new HTTPException(401, { res: c.body(null, 401) });
        if (settings.revision() !== revision) {
          throw new HTTPException(409, { res: c.json({ code: "versionConflict" }, 409) });
        }
      },
    };
  }
  async function extensionSession() {
    const revision = settings.revision();
    function check() {
      if (settings.revision() !== revision) throw new HTTPException(409);
    }
    const connection = await settings.selectedConnection();
    if (!connection || !issuer || !subject) throw new HTTPException(503);
    const catalog = await readProjectCatalog(connection);
    const { clients, connectionId, organizationId, userId, memberId } = catalog;
    check();
    return { check, clients: clients.filter(client => !client.archived), timeZone: "Asia/Tokyo",
      scope: { connectionId, organizationId, userId, memberId, issuer, subject },
      async memberships(reader: PoolClient) {
        const project = projectSession(catalog, reader);
        const known = new Set(catalog.projects.map(p => p.id));
        return (await readScopedMemberships(project, project)).filter(p => known.has(p.id));
      },
    };
  }
  app.route("/v1/extensions", extensionRoutes(extensions, pool && extensionStore(pool), async c => {
    const access = requestScope(c);
    const session = await extensionSession();
    access.check();
    return { ...session, ...access };
  }));
  if (extensions?.installed.some(item => item.reports) && pool) {
    app.route("/v1/reports", reportRoutes(extensions.installed, reportStore(pool), extensionSession, requestScope));
  }
  app.route("/v1/projects", createProjectRoutes(async (_request, c) => {
    const access = requestScope(c);
    const connection = await settings.selectedConnection();
    access.check();
    if (!connection) return null;
    if (!historyStore) throw new Error("Project storage unavailable");
    const catalog = await readProjectCatalog(connection);
    access.check();
    return { ...projectSession(catalog), access };
  }));
  async function summaryAccess(c: Context, access: { stamp: string; check(): void }, withRecords: boolean, writing = false) {
    const connection = await settings.selectedConnection();
    access.check();
    if (!connection) {
      if (writing) throw new HTTPException(409, { res: c.json({ code: "versionConflict" }, 409) });
      throw new Error("Connection unavailable");
    }
    const read = await openSolidtimeRead(connection);
    const snapshot = { ...read.catalog, connectionId: connection.connectionId };
    const records = withRecords ? await read.records() : null;
    access.check();
    const { memberId, organizationId, connectionId, clients } = snapshot;
    const session = historyStore && projectSession(snapshot);
    const source = {
      editIdentity: [snapshot.userId, access.stamp],
      checkAccess: access.check,
      context: { memberId, organizationId, connectionId, asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        timeZone: "Asia/Tokyo", weekStartsOn: "monday" as const },
      clients,
      async readRecords() {
        const projects = session ? await readScopedMemberships(session, session) : [];
        const work = records ?? await read.records();
        return { entries: work.calculationEntries, projects,
          archivedProjectIds: new Set(snapshot.projects.filter(p => p.archived).map(p => p.id)) };
      },
      async readDeviceActivity() { return { status: "unconnected" as const }; },
    };
    const scope = digest(JSON.stringify([issuer, subject, env.OIDC_CLIENT_ID, connectionId, organizationId, snapshot.userId, memberId]));
    return { ...access, clients, scope, source };
  }
  const grants = pool && permissions(pool);
  const secrets = [env.SOLIDTIME_TOKEN, env.OIDC_CLIENT_SECRET].filter((s): s is string => !!s);
  app.route("/v1/mcp-settings", permissionRoutes(grants, c => summaryAccess(c, requestScope(c), false), secrets));
  app.route("/mcp", mcpRoutes(grants, store, async c => {
    if (!owner.origin) throw new HTTPException(403);
    const revision = settings.revision();
    return summaryAccess(c, { stamp: String(revision), check() {
      if (revision !== settings.revision()) throw new HTTPException(403);
    } }, false);
  }, owner.origin, secrets));
  app.route("/v1", summaryRoutes(async c => {
    const writing = c.req.method === "PUT";
    return (await summaryAccess(c, requestScope(c), !writing, writing)).source;
  }, store));
  return app;
}
