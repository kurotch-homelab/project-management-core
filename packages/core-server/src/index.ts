import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Pool } from "pg";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { summaryRoutes, type ContractStore, type SummarySources } from "../summary/routes.ts";
import { createProjectHistoryStore, createProjectRoutes, readScopedMemberships, type ProjectSession } from "../projects/index.ts";
import { connectionSettings, SelectionConflict } from "../auth/connection.ts";
import { ownerAccess } from "../auth/owner.ts";

// Shared by the ordinary server and the explicitly selected, synthetic demo process.
export function publicApp() {
  const app = new Hono();
  app.get("/api/health", c => c.text("ok"));
  return app;
}

export function createApp(env: NodeJS.ProcessEnv = {}, store?: ContractStore) {
  const app = publicApp();
  const owner = ownerAccess(env);
  const settings = connectionSettings(env);
  const pool = env.CONTRACT_DATABASE_URL ? new Pool({ connectionString: env.CONTRACT_DATABASE_URL }) : null;
  if (!store && pool) store = createMonthlyContractStore(pool);
  const historyStore = pool && createProjectHistoryStore(pool);
  function projectSession(catalog: ProjectSession["catalog"]): ProjectSession {
    if (!historyStore) throw new Error("Project storage unavailable");
    const { connectionId, organizationId, userId, memberId } = catalog;
    return { catalog, scope: { connectionId, organizationId, userId, memberId }, store: historyStore,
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
  app.route("/v1/projects", createProjectRoutes(async () => historyStore ? projectSession(await settings.readCatalog()) : null));
  app.route("/v1", summaryRoutes(async (): Promise<SummarySources> => {
    const snapshot = await settings.readSnapshot();
    const { memberId, organizationId, connectionId, clients, calculationEntries } = snapshot;
    const session = historyStore && projectSession(snapshot);
    return {
      context: { memberId, organizationId, connectionId, asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        timeZone: "Asia/Tokyo", weekStartsOn: "monday" },
      clients,
      async readRecords() {
        const projects = session ? await readScopedMemberships(session, session) : [];
        return { entries: calculationEntries, projects };
      },
      async readDeviceActivity() { return { status: "unconnected" }; },
      async readForecast() { return { status: "unavailable", seconds: null }; },
    };
  }, store));
  return app;
}
