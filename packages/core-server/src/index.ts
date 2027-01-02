import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import type { Pool, PoolClient } from "pg";
import { createPool } from "../database/index.ts";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { summaryRoutes, type ContractStore } from "../summary/routes.ts";
import { createProjectHistoryStore, createProjectRoutes, projectDirectory, readProjectCatalog, readScopedMemberships, type ProjectSession } from "../projects/index.ts";
import { listProjectHistories } from "../projects/postgres.ts";
import { connectionSettings, SelectionConflict, type SolidtimeCredential } from "../auth/connection.ts";
import { ownerSummarySource } from "../summary/owner-source.ts";
import { mailSettingsRoutes } from "../mail/routes.ts";
import { automaticDailyLimit, startDueReports } from "../reports/automatic.ts";
import { claimGeneration, extendGeneration, finishGeneration, receiveDeviceMaterials } from "../reports/device-routes.ts";
import { reportGeneration } from "../reports/generation.ts";
import { purgeMaterials } from "../reports/material-store.ts";
import type { EntrySource } from "../reports/entries.ts";
import { periodRange } from "../reports/plan.ts";
import { extensionVersion } from "../reports/queue.ts";
import { reportRoutes } from "../reports/routes.ts";
import { reportSettingsRoutes } from "../reports/settings-routes.ts";
import { reportStore } from "../reports/postgres.ts";
import { emptyExtensionDirectory, extensionRoutes } from "../extensions/routes.ts";
import { extensionStore } from "../extensions/postgres.ts";
import type { ExtensionConfiguration, ExtensionScope } from "../extensions/registry.ts";
import { mcpRoutes, permissionRoutes } from "../mcp/routes.ts";
import { digest, permissions } from "../mcp/store.ts";
import { ownerAccess, ownerPolicy } from "../auth/owner.ts";
import { registrationRoutes, RegistrationRefused, type TimeRegistration } from "../registration/routes.ts";
import { registrationStore } from "../registration/store.ts";
import { readScopedActivity } from "../sync/activity.ts";
import { createSolidtimeTimeEntry, readSolidtime, findLongEntries, readSolidtimeIdentity, readSolidtimeMaterials, SolidtimeRefusal } from "../solidtime/index.ts";
import { candidateReport } from "../sync/candidates.ts";
import { deviceSettingsRoutes } from "../sync/owner-routes.ts";
import { receiveDeviceEvents, receiveDeviceRegistration, receiveDeviceStatus } from "../sync/routes.ts";

export type { AllowedClient as McpAllowedClient, Change as McpChange, Connection as McpConnection } from "../mcp/store.ts";
export type { SolidtimeCredential } from "../auth/connection.ts";
export type { Device } from "../sync/devices.ts";
export type { Workspace } from "../sync/workspaces.ts";
export type { ExtensionDirectory } from "../extensions/routes.ts";
export type { ReportConfiguration, ReportInput } from "../reports/materials.ts";
export type { ReportDivision, ReportField, ReportFixedPart, ReportInputType, ReportPart, ReportTextChange, ReportTextPart, SplitReport, WriteReportText } from "../reports/parts.ts";
export type { ReportChange, ReportReview, ShownReview } from "../reports/review.ts";
export type { ReportGeneration, ReportJob, ReportMethod, ReportProvider } from "../reports/postgres.ts";
export type { ReportSources } from "../reports/plan.ts";
export type { CheckedTime, DraftStanding } from "../reports/standing.ts";
export type { ReportSettings } from "../reports/settings-routes.ts";
export type { MaterialWorkspace } from "../reports/material-store.ts";
export type { FinishReport, ReportSection } from "../reports/sections.ts";
export type { BuildReportPrompt, ReportProject, ReportPrompt, ReportPromptContext } from "../reports/prompts.ts";
export type { ExtensionConfiguration, ExtensionScope, InstalledExtension } from "../extensions/registry.ts";
export type { TimeRegistration, MockRegistration } from "../registration/routes.ts";
export { RegistrationRefused } from "../registration/routes.ts";

// Shared by the ordinary server and the explicitly selected, synthetic demo process.
export function publicApp() {
  const app = new Hono();
  // Says that the process answers, and nothing about the database. A restart would not bring that back.
  app.get("/api/health", c => c.text("ok"));
  return app;
}

/** Replaces the pace of reports in tests. The time itself comes from `report_clock` in the database. */
export interface ReportTiming { tickMs?: number; /** The first wait after a failure. */ retryMs?: number; signal?: AbortSignal;
  /** How long a report may hold its locks for the time record service. */ readLimitMs?: number;
  /** Hears of every step of the background work, and calls what it returns when the step has ended. A test waits for work, not for time. */
  watch?(step: number, steps: number): () => void }

/** `solidtime` supplies a renewable bearer token; leave `SOLIDTIME_TOKEN` unset when passing it. */
export function createApp(env: NodeJS.ProcessEnv = {}, store?: ContractStore, extensions?: ExtensionConfiguration,
  registration?: TimeRegistration, solidtime?: SolidtimeCredential, timing: ReportTiming = {}) {
  const app = publicApp();
  const owner = ownerAccess(env);
  // Device-only installations can omit OIDC. An explicit mode must select a valid fixed subject.
  const deviceEnabled = env.OIDC_ACCESS_MODE === undefined || ownerPolicy(env)?.mode === "fixed-subject";
  const pool = deviceEnabled && env.CONTRACT_DATABASE_URL ? createPool({ connectionString: env.CONTRACT_DATABASE_URL,
    // The timers below use the pool now and then. Its idle connections must not keep a finished process alive.
    allowExitOnIdle: true }) : null;
  const secrets = [env.SOLIDTIME_TOKEN, env.OIDC_CLIENT_SECRET].filter((s): s is string => !!s);
  const configured = secrets.length;
  const settings = connectionSettings(owner.fixedOwner ? env : {}, owner.fixedOwner && solidtime ? {
    async token() {
      const token = await solidtime.token();
      // Names entered by the owner are checked against the token in use as well.
      if (token) secrets[configured] = token;
      return token;
    },
    rejected: token => solidtime.rejected?.(token),
  } : undefined);
  const privateHeaders: MiddlewareHandler = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  };
  app.use("/auth/*", privateHeaders);
  app.use("/v1/*", privateHeaders);
  owner.register(app);
  app.post("/v1/device-events", receiveDeviceEvents(pool));
  app.post("/v1/device-registrations", receiveDeviceRegistration(pool));
  app.post("/v1/device-status", receiveDeviceStatus(pool));
  app.post("/v1/device-materials", receiveDeviceMaterials(pool));
  if (pool) {
    // Texts expire even where no report is made any more. A database without the tables has nothing to delete.
    const purge = () => void purgeMaterials(pool).catch(() => {});
    setTimeout(purge, 60_000).unref();
    setInterval(purge, 3600_000).unref();
  }
  let generation: ReturnType<typeof reportGeneration> | null = null;
  app.post("/v1/device-generation/claim", claimGeneration(pool, () => generation));
  app.post("/v1/device-generation/:jobId/heartbeat", extendGeneration(pool, () => generation));
  app.post("/v1/device-generation/:jobId/result", finishGeneration(pool, () => generation));
  app.use("/v1/*", owner.guard);

  const sessionTag = (c: Context) => owner.session(c)?.tag;
  // Extensions rebuild the view of a request from the settings ETag, so both must carry the same stamp.
  const viewStamp = (tag: string | undefined, revision: number) => `${tag}.${revision}.${settings.entryScope}`;
  function settingsResponse(c: Context, { revision, selection }: Awaited<ReturnType<typeof settings.status>>) {
    const tag = sessionTag(c);
    if (!tag) return c.body(null, 401);
    c.header("ETag", `"${viewStamp(tag, revision)}"`);
    return c.json(selection);
  }
  app.get("/v1/settings", async c => {
    try {
      return settingsResponse(c, await settings.status());
    } catch {
      return c.body(null, 503);
    }
  });
  // Register single-owner services only when their data has a known owner.
  if (!owner.fixedOwner) {
    if (!extensions?.installed.length) app.get("/v1/extensions", emptyExtensionDirectory);
    app.all("/v1/*", c => c.body(null, 403));
    app.all("/mcp", privateHeaders, c => c.body(null, owner.origin ? 403 : 401));
    return app;
  }
  const { issuer, subject } = owner.fixedOwner;
  if (!store && pool) store = createMonthlyContractStore(pool);
  const historyStore = pool && createProjectHistoryStore(pool, owner.fixedOwner);
  function projectSession(catalog: ProjectSession["catalog"], reader?: PoolClient): ProjectSession {
    if (!historyStore) throw new Error("Project storage unavailable");
    const { connectionId, organizationId, userId, memberId } = catalog;
    const store = reader ? { ...historyStore, list: (scope: ProjectSession["scope"]) => listProjectHistories(reader, scope) } : historyStore;
    return { catalog, scope: { connectionId, organizationId, userId, memberId }, store,
      timeZone: "Asia/Tokyo", asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
  }
  app.put("/v1/settings", bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const value: unknown = await c.req.json().catch(() => undefined);
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("organizationId" in value) ||
        (value.organizationId !== null && typeof value.organizationId !== "string")) return c.body(null, 400);
    try {
      const result = await settings.update(value.organizationId, () => Boolean(sessionTag(c)));
      return result ? settingsResponse(c, result) : c.body(null, 400);
    } catch (error) {
      if (!sessionTag(c)) return c.body(null, 401);
      if (error instanceof SelectionConflict) return c.body(null, 409);
      return c.body(null, 503);
    }
  });
  function requestScope(c: Context) {
    const revision = settings.revision();
    const tag = sessionTag(c);
    return {
      stamp: viewStamp(tag, revision),
      check() {
        if (!sessionTag(c)) throw new HTTPException(401, { res: c.body(null, 401) });
        if (settings.revision() !== revision) {
          throw new HTTPException(409, { res: c.json({ code: "versionConflict" }, 409) });
        }
      },
    };
  }
  app.route("/v1/settings/mail", mailSettingsRoutes(pool, owner.fixedOwner, sessionTag));
  async function extensionSession() {
    const revision = settings.revision();
    function check() {
      if (settings.revision() !== revision) throw new HTTPException(409);
    }
    const connection = await settings.selectedConnection();
    if (!connection) throw new HTTPException(503);
    const catalog = await readProjectCatalog(connection);
    const { clients, connectionId, organizationId, userId, memberId } = catalog;
    check();
    return { check, clients: clients.filter(client => !client.archived), projects: catalog.projects, timeZone: "Asia/Tokyo",
      scope: { connectionId, organizationId, userId, memberId, issuer, subject },
    };
  }
  app.route("/v1/extensions", extensionRoutes(extensions, pool && extensionStore(pool), async c => {
    const access = requestScope(c);
    const session = await extensionSession();
    access.check();
    return { ...session, ...access };
  }));
  // Reports use the same entry scope and verified identity as summary reads.
  async function reportConnection(scope: Readonly<ExtensionScope>) {
    const connection = await settings.selectedConnection();
    if (!connection || connection.connectionId !== scope.connectionId || connection.organizationId !== scope.organizationId || scope.issuer !== issuer || scope.subject !== subject) {
      throw new Error("Report source unavailable");
    }
    return connection;
  }
  type ReportOwner = Awaited<ReturnType<typeof extensionSession>>;
  const wire = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
  /** Most entries that reach into a period began within a week before it. The others are looked for. */
  const usual = (from: Date) => from.getTime() - 7 * 86400_000;
  const timeSource: EntrySource<ReportOwner> = {
    limitMs: timing.readLimitMs,
    async prepare({ scope, timeZone }, period) {
      const { from } = periodRange(period, timeZone);
      return findLongEntries(await reportConnection(scope), wire(usual(from)), wire(from.getTime()));
    },
    async read({ scope, timeZone }, period, early, signal) {
      const connection = await reportConnection(scope);
      const { from, until } = periodRange(period, timeZone);
      const single = early.length <= 20 ? early.map(start => ({ start, end: wire(Date.parse(start) + 1000) })) : [];
      const start = early.length > 20 ? early[0] : wire(usual(from));
      const read = await readSolidtimeMaterials(connection, [{ start, end: wire(until.getTime()) }, ...single], signal);
      if (read.organizationId !== scope.organizationId || read.userId !== scope.userId || read.memberId !== scope.memberId) throw new Error("Report source unavailable");
      const touches = (row: { start: string; end: string }) => Date.parse(row.end) > from.getTime() && Date.parse(row.start) < until.getTime();
      const { connectionId } = connection;
      return { work: read.work.filter(touches), rows: read.materials.filter(touches).map(row => ({ issuer, subject, connectionId, organizationId: read.organizationId,
        userId: read.userId, memberId: read.memberId, ...row })) };
    },
  };
  const providers = new Map(extensions?.installed.flatMap(({ extension, reports }) => reports ? [[extension.id, { reports, source: timeSource }] as const] : []));
  if (providers.size && pool) {
    const { tickMs = 30_000, retryMs = tickMs, signal, watch } = timing;
    const versions = new Map([...providers].map(([id, { reports }]) => [id, extensionVersion(reports)]));
    const { app: reportApp, resume } = reportRoutes(providers, reportStore(pool, versions, retryMs), extensionSession, requestScope, pool, versions, retryMs);
    app.route("/v1/reports", reportApp);
    app.route("/v1", reportSettingsRoutes(pool, versions, extensionSession, requestScope));
    const active = generation = reportGeneration(pool, providers, versions, extensionSession, retryMs);
    // Everything here is decided by the database, so several servers can do it at once and a restart loses nothing.
    // REPORT_AUTOMATIC_DAILY_LIMIT=0 leaves every report to the owner.
    const configured = env.REPORT_AUTOMATIC_DAILY_LIMIT ?? String(automaticDailyLimit);
    if (!/^[0-9]{1,4}$/.test(configured)) throw new Error("Unsupported REPORT_AUTOMATIC_DAILY_LIMIT");
    const dailyLimit = Number(configured);
    const steps = [active.lapse, active.finishReceived, active.expire, resume,
      () => startDueReports(pool, providers, versions, extensionSession, { limit: dailyLimit, waitMs: 10 * tickMs, retryMs })];
    // Each of them goes on by itself, so a slow or failing one does not hold up the others. They are tried again.
    const busy = new Set<number>();
    const timer = setInterval(() => steps.forEach((step, index) => {
      if (busy.has(index)) return;
      busy.add(index);
      const done = watch?.(index, steps.length);
      void step().catch(() => {}).finally(() => { busy.delete(index); done?.(); });
    }), tickMs).unref();
    signal?.addEventListener("abort", () => clearInterval(timer), { once: true });
  }
  app.route("/v1/projects", createProjectRoutes(async (_request, c) => {
    const access = requestScope(c);
    const connection = await settings.selectedConnection();
    access.check();
    if (!connection) return null;
    if (!historyStore) throw new Error("Project storage unavailable");
    if (c.req.method === "GET" && c.req.query("include") === "unconfirmedMonths") {
      const snapshot = await readSolidtime(connection);
      access.check();
      return { ...projectSession({ ...snapshot, connectionId: connection.connectionId }), access, entries: snapshot.calculationEntries };
    }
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
    const source = await ownerSummarySource(connection, historyStore, { catalogOnly: !withRecords, pool, owner: { issuer, subject } });
    access.check();
    const { connectionId, organizationId, memberId } = source.context;
    const scope = digest(JSON.stringify([issuer, subject, env.OIDC_CLIENT_ID, connectionId, organizationId, source.userId, memberId]));
    return { ...access, clients: source.clients, scope,
      source: { ...source, editIdentity: [source.userId, access.stamp], checkAccess: access.check } };
  }
  const grants = pool && permissions(pool);
  app.route("/v1/mcp-settings", permissionRoutes(grants, c => summaryAccess(c, requestScope(c), false), secrets));
  app.route("/mcp", mcpRoutes(grants, store, async c => {
    if (!owner.origin) throw new HTTPException(403);
    const revision = settings.revision();
    return summaryAccess(c, { stamp: `${revision}.${settings.entryScope}`, check() {
      if (revision !== settings.revision()) throw new HTTPException(403);
    } }, false);
  }, owner.origin, secrets));
  async function reportSources(c: Context) {
    const writing = c.req.method === "PUT";
    return (await summaryAccess(c, requestScope(c), !writing, writing)).source;
  }
  // TIME_REGISTRATION=solidtime writes confirmed candidates to the selected connection.
  if (!registration && env.TIME_REGISTRATION === "solidtime") {
    registration = { async register(input) {
      // Nothing has been sent yet, so an unavailable credential releases the reservation.
      const connection = await settings.selectedConnection().catch(() => null);
      if (!connection || connection.connectionId !== input.connectionId || connection.organizationId !== input.organizationId) {
        throw new RegistrationRefused();
      }
      try {
        return { entryId: await createSolidtimeTimeEntry(connection, input) };
      } catch (error) {
        throw error instanceof SolidtimeRefusal ? new RegistrationRefused() : error;
      }
    } };
  } else if (env.TIME_REGISTRATION !== undefined && env.TIME_REGISTRATION !== "off" && !registration) {
    throw new Error("Unsupported TIME_REGISTRATION");
  }
  app.route("/v1/registration", registrationRoutes(pool && registrationStore(pool), registration, async c => {
    const access = requestScope(c);
    const connection = await settings.selectedConnection();
    if (!connection) throw new HTTPException(409);
    const snapshot = await readSolidtime(connection);
    const project = projectSession({ ...snapshot, connectionId: connection.connectionId });
    const context = { ...project.scope, asOf: project.asOf, timeZone: project.timeZone, weekStartsOn: "monday" as const };
    const readActivity = (db: Pool | PoolClient | null) => readScopedActivity(db, { issuer, subject, userId: snapshot.userId }, context);
    const [directory, activity] = await Promise.all([projectDirectory(project), readActivity(pool)]);
    access.check();
    return { ...access, context, directory, activity, readActivity, entries: snapshot.calculationEntries, issuer, subject };
  }));
  app.route("/v1", deviceSettingsRoutes(pool, {
    async session(c) {
      const { check } = requestScope(c);
      const connection = await settings.selectedConnection();
      check();
      if (!connection) return null;
      const identity = await readSolidtimeIdentity(connection);
      return { scope: { issuer, subject, connectionId: connection.connectionId, ...identity }, check };
    },
    async projectExists(_c, scope, projectId) {
      const connection = await settings.selectedConnection();
      if (!connection) return false;
      const catalog = await readProjectCatalog(connection);
      return catalog.organizationId === scope.organizationId && catalog.projects.some(project => project.id === projectId);
    },
  }));
  app.get("/v1/candidates", async c => {
    try {
      const source = await reportSources(c);
      const activity = await source.readDeviceActivity();
      const report = candidateReport(source.context, activity, source.entries!);
      source.checkAccess();
      return c.json(report);
    } catch (error) {
      return error instanceof HTTPException ? error.getResponse() : c.body(null, 503);
    }
  });
  app.route("/v1", summaryRoutes(reportSources, store));
  return app;
}
