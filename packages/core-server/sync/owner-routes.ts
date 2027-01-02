import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";
import { deleteMaterials } from "../reports/material-store.ts";
import { jsonContent } from "./auth.ts";
import { identifier, plainText, record, workspaceName } from "./batch.ts";
import { listDevices, renameDevice, revokeDevice } from "./devices.ts";
import { createPairing } from "./pairing.ts";
import type { OwnerScope } from "./scope.ts";
import { listWorkspaces, saveWorkspaceAssignment } from "./workspaces.ts";

interface Session {
  scope: OwnerScope;
  check(): void;
}

interface Options {
  /** The verified scope of the signed-in owner, or null without a selected connection. */
  session(c: Context): Promise<Session | null>;
  projectExists(c: Context, scope: OwnerScope, projectId: string): Promise<boolean>;
}

/** Device and workspace settings. Mount behind the owner's guard, which also checks the origin of changes. */
export function deviceSettingsRoutes(pool: Pool | null, options: Options) {
  const app = new Hono();
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.body(null, 503));

  async function open(c: Context) {
    if (!pool) throw new Error("Device storage unavailable");
    const session = await options.session(c);
    if (!session) throw new HTTPException(503, { res: c.json({ code: "unconnected" }, 503) });
    session.check();
    return { pool, ...session };
  }
  const invalid = (c: Context) => c.json({ code: "invalidInput" }, 400);
  const limit = bodyLimit({ maxSize: 4096, onError: c => c.body(null, 413) });
  async function input(c: Context, fields: readonly string[]) {
    if (!jsonContent(c)) throw new HTTPException(415);
    const value: unknown = await c.req.json().catch(() => null);
    return record(value) && Object.keys(value).every(key => fields.includes(key)) ? value : null;
  }

  app.get("/devices", async c => {
    const { pool, scope, check } = await open(c);
    const devices = await listDevices(pool, scope);
    check();
    return c.json({ devices });
  });
  app.post("/devices/pairings", limit, async c => {
    const value = await input(c, ["deviceId"]);
    if (!value || (Object.hasOwn(value, "deviceId") && !identifier(value.deviceId))) return invalid(c);
    const { pool, scope } = await open(c);
    const pairing = await createPairing(pool, scope, value.deviceId as string | undefined);
    return pairing ? c.json(pairing, 201) : c.json({ code: "notReconnectable" }, 409);
  });
  app.patch("/devices/:deviceId", limit, async c => {
    const value = await input(c, ["name"]);
    if (!value || !plainText(value.name, 60)) return invalid(c);
    const { pool, scope } = await open(c);
    return c.body(null, await renameDevice(pool, scope, c.req.param("deviceId"), value.name.trim()) ? 204 : 404);
  });
  app.post("/devices/:deviceId/revoke", limit, async c => {
    if (!await input(c, [])) return invalid(c);
    const { pool, scope } = await open(c);
    return c.body(null, await revokeDevice(pool, scope, c.req.param("deviceId")) ? 204 : 404);
  });

  app.get("/workspaces", async c => {
    const { pool, scope, check } = await open(c);
    const workspaces = await listWorkspaces(pool, scope);
    check();
    return c.json({ workspaces });
  });
  app.put("/workspaces", limit, async c => {
    const value = await input(c, ["workspace", "projectId", "excluded", "version"]);
    if (!value || !workspaceName(value.workspace) || typeof value.excluded !== "boolean" ||
        !(value.projectId === null || (typeof value.projectId === "string" && value.projectId)) ||
        typeof value.version !== "number" || !Number.isSafeInteger(value.version) || value.version < 0) return invalid(c);
    const { workspace, projectId, excluded, version } = value as { workspace: string; projectId: string | null; excluded: boolean; version: number };
    const { pool, scope, check } = await open(c);
    const known = (await listWorkspaces(pool, scope)).some(row => row.workspace === workspace);
    if (!known || (projectId !== null && !await options.projectExists(c, scope, projectId))) return invalid(c);
    check();
    const saved = await saveWorkspaceAssignment(pool, scope, { workspace, projectId, excluded, version });
    return saved ? c.json(saved) : c.json({ code: "versionConflict" }, 409);
  });
  // Devices send materials whether or not an extension makes reports of them, so the owner can always delete them.
  app.post("/workspaces/delete-materials", limit, async c => {
    const value = await input(c, ["workspace"]);
    if (!value || !workspaceName(value.workspace)) return invalid(c);
    const { pool, scope, check } = await open(c);
    check();
    return c.json({ deleted: await deleteMaterials(pool, scope, value.workspace) });
  });
  return app;
}
