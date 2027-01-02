import { createHash } from "node:crypto";
import type { Context } from "hono";
import type { Pool, PoolClient } from "pg";

const activeDevice = `
  SELECT device_id, received_through FROM public.sync_devices
  WHERE credential_digest = $1 AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > clock_timestamp())`;

export function sha256(text: string) {
  return createHash("sha256").update(text).digest();
}

const credential = (c: Context) => /^Bearer +([A-Za-z0-9._~+/-]+=*)$/i.exec(c.req.header("Authorization") ?? "")?.[1];

export interface AuthorizedDevice { deviceId: string; digest: Buffer }

/**
 * The registered device whose unexpired, unrevoked credential the request carries. A failed read throws.
 * Compare `deviceId` with the one in the body, and use `lockAuthorizedDevice` in the transaction which writes.
 */
export async function authorizedDevice(c: Context, pool: Pool | null): Promise<AuthorizedDevice | undefined> {
  const token = credential(c);
  if (!pool || !token) return undefined;
  const digest = sha256(token);
  const { rows } = await pool.query<{ device_id: string }>(activeDevice, [digest]);
  return rows[0] && { deviceId: rows[0].device_id, digest };
}

/**
 * The answer to a device whose credential does not count. Whoever holds the credential of an expired or revoked device
 * learns which of the two it is, because the owner has to do something different in each case. Any other credential,
 * or a device ID that does not belong to it, learns nothing. Version 1 has no room for a reason.
 */
export async function refuseDevice(c: Context, pool: Pool | null, protocolVersion: unknown) {
  const token = credential(c);
  const { rows } = pool && token !== undefined && protocolVersion === 2 ? await pool.query<{ reason: "expired" | "revoked" | null }>(`
    SELECT CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at <= clock_timestamp() THEN 'expired' END AS reason
    FROM public.sync_devices WHERE credential_digest = $1`, [sha256(token)]) : { rows: [] };
  const reason = rows.length === 1 ? rows[0].reason : null;
  return c.json({ protocolVersion, code: "credentialExpired", ...(reason !== null && { reason }) }, 401);
}

/** Keeps revocation and reconnection out until the caller's transaction ends. Returns the received position. */
export async function lockAuthorizedDevice(client: PoolClient, { deviceId, digest }: AuthorizedDevice): Promise<string | undefined> {
  const locked = await client.query("SELECT 1 FROM public.sync_devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
  if (!locked.rowCount) return undefined;
  // A separate statement evaluates the DB clock after any lock wait has finished.
  const { rows } = await client.query<{ received_through: string }>(
    activeDevice + " AND device_id = $2", [digest, deviceId]);
  return rows[0]?.received_through;
}

export function jsonContent(c: Context) {
  return c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() === "application/json";
}

/** The body as text, or null once it exceeds the limit. The rest is not kept. */
export async function readText(c: Context, maxBytes: number): Promise<string | null> {
  if (Number(c.req.header("Content-Length") ?? 0) > maxBytes) return null;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder().decode(Buffer.concat(chunks));
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}
