import type { Context, Handler } from "hono";
import type { Pool } from "pg";
import { authorizedDevice, jsonContent, readText, refuseDevice, type AuthorizedDevice } from "../sync/auth.ts";
import { identifier, parseWire, record } from "../sync/batch.ts";
import type { reportGeneration, RunError, RunResult } from "./generation.ts";
import { parseMaterials, saveMaterials } from "./material-store.ts";
import type { ReportProvider } from "./postgres.ts";

const protocolVersion = 2;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const secret = /^[A-Za-z0-9_-]{43}$/;
const errors: readonly string[] = ["notInstalled", "notSignedIn", "limitReached", "timeout", "failed"];
type Generation = ReturnType<typeof reportGeneration>;
const reply = (c: Context, status: 400 | 409 | 422, code: string) => c.json({ protocolVersion, code }, status);

/** Checks the credential, size, version and device ID that all report requests share. Nothing of a body is logged. */
function deviceRequest(pool: Pool | null, maximum: number,
  handle: (c: Context, pool: Pool, device: AuthorizedDevice, value: Record<string, unknown>) => Promise<Response>): Handler {
  return async c => {
    try {
      const device = await authorizedDevice(c, pool);
      if (!pool || !device) return await refuseDevice(c, pool, protocolVersion);
      const text = jsonContent(c) ? await readText(c, maximum) : null;
      const value = text === null ? undefined : parseWire(text);
      if (!record(value) || typeof value.protocolVersion !== "number" || value.protocolVersion < 0) return reply(c, 400, "invalidRequest");
      if (value.protocolVersion !== protocolVersion) return reply(c, 422, "unsupportedVersion");
      if (!identifier(value.deviceId)) return reply(c, 400, "invalidRequest");
      if (value.deviceId !== device.deviceId) return await refuseDevice(c, pool, protocolVersion);
      const { protocolVersion: _, ...fields } = value;
      return await handle(c, pool, device, fields);
    } catch {
      return c.body(null, 503);
    }
  };
}

export function receiveDeviceMaterials(pool: Pool | null): Handler {
  return deviceRequest(pool, 512 * 1024, async (c, pool, device, value) => {
    const batch = parseMaterials(value);
    if (!batch) return reply(c, 400, "invalidRequest");
    const accepted = await saveMaterials(pool, device, batch.items);
    return accepted ? c.json({ protocolVersion, deviceId: device.deviceId, accepted }) : await refuseDevice(c, pool, protocolVersion);
  });
}

/** Without reports there is never a job, and every lease is unknown. */
export function claimGeneration(pool: Pool | null, generation: () => Generation | null): Handler {
  return deviceRequest(pool, 4096, async (c, _pool, device, value) => {
    const { providers } = value;
    if (Object.keys(value).length !== 2 || !Array.isArray(providers) || !providers.length || new Set(providers).size !== providers.length ||
        !providers.every(name => name === "claude" || name === "codex")) return reply(c, 400, "invalidRequest");
    const job = await generation()?.claim(device, providers as ReportProvider[]);
    return job ? c.json({ protocolVersion, ...job }) : c.body(null, 204);
  });
}

export function extendGeneration(pool: Pool | null, generation: () => Generation | null): Handler {
  return deviceRequest(pool, 4096, async (c, _pool, device, value) => {
    const id = c.req.param("jobId")!;
    if (Object.keys(value).length !== 2 || !uuid.test(id) || typeof value.lease !== "string" || !secret.test(value.lease)) return reply(c, 400, "invalidRequest");
    return await generation()?.heartbeat(device, id, value.lease) ? c.body(null, 204) : reply(c, 409, "leaseExpired");
  });
}

export function finishGeneration(pool: Pool | null, generation: () => Generation | null): Handler {
  return deviceRequest(pool, 1024 * 1024, async (c, _pool, device, value) => {
    const id = c.req.param("jobId")!;
    const { text, error } = value;
    if (Object.keys(value).length !== 3 || !uuid.test(id) || typeof value.lease !== "string" || !secret.test(value.lease) ||
        !(typeof text === "string" && text.length <= 200_000 && [...text].length <= 100_000 || typeof error === "string" && errors.includes(error))) {
      return reply(c, 400, "invalidRequest");
    }
    const result: RunResult = typeof text === "string" ? { text } : { error: error as RunError };
    return await generation()?.result(device, id, value.lease, result) ? c.body(null, 204) : reply(c, 409, "leaseExpired");
  });
}
