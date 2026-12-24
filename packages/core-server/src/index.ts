import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Pool } from "pg";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { summaryRoutes, type ContractStore, type SummarySources } from "../summary/routes.ts";
import { connectionSettings } from "../auth/connection.ts";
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
  if (!store && env.CONTRACT_DATABASE_URL) {
    store = createMonthlyContractStore(new Pool({ connectionString: env.CONTRACT_DATABASE_URL }));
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

  app.get("/v1/settings", async c => {
    try {
      return c.json(await settings.status());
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
      const result = await settings.update(value.organizationId);
      return result ? c.json(result) : c.body(null, 400);
    } catch {
      return c.body(null, 503);
    }
  });
  app.route("/v1", summaryRoutes(async (): Promise<SummarySources> => {
    const { memberId, organizationId, connectionId, clients, calculationEntries } = await settings.readSnapshot();
    return {
      context: { memberId, organizationId, connectionId, asOf: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        timeZone: "Asia/Tokyo", weekStartsOn: "monday" },
      clients,
      // The reader has current assignments. Only dated membership history can allocate work to a client.
      async readRecords() { return { entries: calculationEntries, projects: [] }; },
      async readDeviceActivity() { return { status: "unconnected" }; },
      async readForecast() { return { status: "unavailable", seconds: null }; },
    };
  }, store));
  return app;
}
