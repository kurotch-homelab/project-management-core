import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { jsonContent } from "../sync/auth.ts";
import { record, workspaceName } from "../sync/batch.ts";
import { deleteMaterials, listMaterialWorkspaces } from "./material-store.ts";
import { haltedNow, markValue, type Versions } from "./queue.ts";
import type { ReportProvider } from "./postgres.ts";
import type { ReportSession } from "./routes.ts";
import { lockOwner } from "./standing.ts";
import { transaction } from "../sync/transaction.ts";

export interface ReportSettings {
  automatic: { enabled: boolean; version: number; /** Why one of the due drafts could not be started. */ problem?: string; /** It waits for another version of the extension or the setting. */ halted?: true };
  provider: { preferred: ReportProvider; version: number };
  /** Devices that offered to write, the most recent first. */
  devices: { number: number; name: string | null; providers: ReportProvider[]; active: boolean }[];
}

const versionNumber = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 2147483647;

/** Settings of automatic drafts, and the materials kept for the owner. Mount behind the owner's guard. */
export function reportSettingsRoutes(pool: Pool, versions: Versions, resolve: () => Promise<ReportSession>,
  requestAccess: (c: Context) => { check(): void }) {
  const app = new Hono();
  app.onError((error, c) => error instanceof HTTPException ? c.body(null, error.status) : c.body(null, 503));
  const limit = bodyLimit({ maxSize: 4096, onError: c => c.body(null, 413) });

  async function open(c: Context) {
    const access = requestAccess(c);
    const session = await resolve();
    access.check();
    return { session, scope: extensionScopeKey(session.scope), check() { access.check(); session.check(); } };
  }
  async function input(c: Context, fields: readonly string[]) {
    if (!jsonContent(c)) throw new HTTPException(415);
    const value: unknown = await c.req.json().catch(() => null);
    if (!record(value) || Object.keys(value).length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) throw new HTTPException(400);
    return value;
  }
  async function target(c: Context) {
    const { clientId, extensionId } = c.req.param() as { clientId: string; extensionId: string };
    if (!versions.has(extensionId)) throw new HTTPException(404);
    const owner = await open(c);
    if (!owner.session.clients.some(client => client.id === clientId)) throw new HTTPException(404);
    return { ...owner, key: [owner.scope, clientId, extensionId] };
  }

  const path = "/report-settings/:clientId/:extensionId" as const;
  app.get(path, async c => {
    const { scope, key, check } = await target(c);
    const { rows: [automatic] } = await pool.query<ReportSettings["automatic"]>(
      "SELECT enabled,version FROM public.report_automation WHERE scope=$1 AND client_id=$2 AND extension_id=$3", key);
    const { rows: [provider] } = await pool.query<ReportSettings["provider"]>(
      "SELECT provider AS preferred,version FROM public.report_preferences WHERE scope=$1", [scope]);
    const { rows: devices } = await pool.query<ReportSettings["devices"][number]>(`SELECT d.display_number AS number,d.name,g.providers,
        g.claimed_at > public.report_clock()-interval '2 minutes' AS active
      FROM public.report_generators g JOIN public.sync_devices d USING (device_id)
      WHERE g.scope=$1 AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > public.report_clock()) ORDER BY g.claimed_at DESC`, [scope]);
    const { rows: [waiting] } = await pool.query<{ reason: string; halted: boolean }>(`SELECT coalesce(away.reason,j.reason) AS reason,away.scope IS NULL AND ${haltedNow} AS halted
      FROM public.report_jobs j LEFT JOIN public.report_outages away ON away.scope=j.scope
      WHERE (j.scope,j.client_id,j.extension_id)=($1,$3,$4) AND j.state='planned' AND coalesce(away.reason,j.reason) IS NOT NULL ORDER BY j.attempts DESC LIMIT 1`,
    [key[0], markValue(versions), key[1], key[2]]);
    check();
    return c.json({ automatic: { ...automatic ?? { enabled: true, version: 0 }, ...(waiting && { problem: waiting.reason, ...(waiting.halted && { halted: true as const }) }) }, provider: provider ?? { preferred: "claude", version: 0 }, devices } satisfies ReportSettings);
  });
  app.put(`${path}/automatic` as const, limit, async c => {
    const { enabled, version } = await input(c, ["enabled", "version"]);
    if (typeof enabled !== "boolean" || !versionNumber(version)) return c.body(null, 400);
    const { key, check, session } = await target(c);
    const saved = await transaction(pool, async db => {
      await lockOwner(db, session.scope);
      check();
      const { rowCount } = version === 0
      ? await db.query("INSERT INTO public.report_automation (scope,client_id,extension_id,enabled,version) VALUES ($1,$2,$3,$4,1) ON CONFLICT DO NOTHING", [...key, enabled])
      : await db.query("UPDATE public.report_automation SET enabled=$4,version=version+1,enabled_at=CASE WHEN $4 AND NOT enabled THEN public.report_clock() ELSE enabled_at END WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND version=$5", [...key, enabled, version]);
      return rowCount === 1;
    });
    return c.body(null, saved ? 204 : 409);
  });
  app.put("/report-provider", limit, async c => {
    const { preferred, version } = await input(c, ["preferred", "version"]);
    if ((preferred !== "claude" && preferred !== "codex") || !versionNumber(version)) return c.body(null, 400);
    const { scope, check } = await open(c);
    check();
    const { rowCount } = version === 0
      ? await pool.query("INSERT INTO public.report_preferences (scope,provider,version) VALUES ($1,$2,1) ON CONFLICT DO NOTHING", [scope, preferred])
      : await pool.query("UPDATE public.report_preferences SET provider=$2,version=version+1 WHERE scope=$1 AND version=$3", [scope, preferred, version]);
    return c.body(null, rowCount ? 204 : 409);
  });

  app.get("/report-materials", async c => {
    const { scope, check } = await open(c);
    const workspaces = await listMaterialWorkspaces(pool, scope);
    check();
    return c.json({ workspaces });
  });
  app.post("/report-materials/delete", limit, async c => {
    const { workspace } = await input(c, ["workspace"]);
    if (!workspaceName(workspace)) return c.body(null, 400);
    const { session, check } = await open(c);
    check();
    return c.json({ deleted: await deleteMaterials(pool, session.scope, workspace) });
  });
  return app;
}
