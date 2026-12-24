import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";
import { mailStore, type MailOwner } from "./store.ts";

export function mailSettingsRoutes(pool: Pool | null, owner: MailOwner, session: (c: Context) => string | undefined) {
  const app = new Hono();
  const store = pool && mailStore(pool, owner);

  function sessionId(c: Context) {
    const tag = session(c);
    if (!tag) throw new HTTPException(401);
    return tag;
  }

  function response(c: Context, saved: Awaited<ReturnType<NonNullable<typeof store>["read"]>>) {
    c.header("ETag", `"${sessionId(c)}.${saved.version}"`);
    return c.json({ weekly: saved.weekly, monthly: saved.monthly });
  }
  app.onError((error, c) => error instanceof HTTPException ? c.body(null, error.status) : c.body(null, 503));
  app.get("/", async c => store ? response(c, await store.read()) : c.body(null, 503));
  app.put("/:kind", bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    const kind = c.req.param("kind");
    if (kind !== "weekly" && kind !== "monthly") return c.body(null, 404);
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Object.keys(body).length !== 1 ||
        !("enabled" in body) || typeof body.enabled !== "boolean") return c.body(null, 400);
    const tag = sessionId(c);
    const expected = /^"([\w-]+)\.(\d+)"$/.exec(c.req.header("If-Match") ?? "");
    if (expected?.[1] !== tag) return c.body(null, 412);
    if (!store) return c.body(null, 503);
    const saved = await store.save(kind, body.enabled, expected[2], () => { sessionId(c); });
    return saved ? response(c, saved) : c.body(null, 412);
  });
  return app;
}
