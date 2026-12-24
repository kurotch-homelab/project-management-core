import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { connectionSettings } from "../auth/connection.ts";
import { ownerAccess } from "../auth/owner.ts";

type PrivateData = { Variables: { readSolidtime: ReturnType<typeof connectionSettings>["readSnapshot"] } };

export function createApp(env: NodeJS.ProcessEnv = {}) {
  const app = new Hono<PrivateData>();
  const owner = ownerAccess(env);
  const settings = connectionSettings(env);
  // Liveness only; checking this endpoint never contacts an integration.
  app.get("/api/health", c => c.text("ok"));

  const privateHeaders: MiddlewareHandler = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  };
  app.use("/auth/*", privateHeaders);
  app.use("/v1/*", privateHeaders);
  owner.register(app);
  app.use("/v1/*", owner.guard, async (c, next) => {
    c.set("readSolidtime", settings.readSnapshot);
    await next();
  });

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
  return app;
}
