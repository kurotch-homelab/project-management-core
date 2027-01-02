import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { sha256 } from "./auth.ts";
import { lockCandidates, scopeColumns, scopeKey, scopeOf, scopeValues, type OwnerScope, type ScopeRow } from "./scope.ts";
import { transaction } from "./transaction.ts";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const codeSymbols = 20;

export type Platform = "windows" | "macos";
interface Registration { code: string; credentialDigest: Buffer; name: string; platform: Platform }
interface Registered { created: boolean; deviceId: string; number: number; expiresAt: string; receivedThrough: number }

const wire = (instant: Date) => instant.toISOString().replace(/\.\d{3}Z$/, "Z");

/** Reads a code as typed, or returns null when the text cannot be one. */
export function normalizeCode(text: string): string | null {
  const symbols = text.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1");
  return symbols.length === codeSymbols && [...symbols].every(symbol => alphabet.includes(symbol)) ? symbols : null;
}

/** Creates a code for a new device, or for reconnecting one. Undefined when that device cannot be reconnected. */
export async function createPairing(pool: Pool, scope: OwnerScope, deviceId?: string) {
  const symbols = Array.from(randomBytes(codeSymbols), byte => alphabet[byte % alphabet.length]).join("");
  return transaction(pool, async db => {
    // One code of the owner is open at a time, also when two pages ask together.
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", [JSON.stringify([scope.issuer, scope.subject])]);
    if (deviceId !== undefined) {
      const { rowCount } = await db.query(`SELECT 1 FROM public.sync_devices WHERE (${scopeColumns}) = ($1, $2, $3, $4, $5, $6)
        AND device_id = $7 AND revoked_at IS NULL`, [...scopeValues(scope), deviceId]);
      if (!rowCount) return undefined;
    }
    await db.query(`DELETE FROM public.device_pairings WHERE expires_at <= clock_timestamp()
      OR (owner_issuer = $1 AND owner_subject = $2 AND used_digest IS NULL)`, [scope.issuer, scope.subject]);
    const { rows: [row] } = await db.query<{ expires_at: Date }>(`
      INSERT INTO public.device_pairings (${scopeColumns}, code_digest, device_id, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, date_trunc('second', clock_timestamp()) + interval '10 minutes')
      RETURNING expires_at`, [...scopeValues(scope), sha256(symbols), deviceId ?? null]);
    return { code: symbols.match(/.{4}/g)!.join("-"), expiresAt: wire(row.expires_at) };
  });
}

interface Pairing extends ScopeRow { device_id: string | null; used_digest: Buffer | null }

// 365 days of 24 hours, whatever the time zone of the database session.
const deviceExpiry = "date_trunc('second', clock_timestamp()) + interval '8760 hours'";

/** The caller holds the lock of the scope, so numbers are given out one at a time. */
async function addDevice(db: PoolClient, pairing: Pairing, { credentialDigest, name, platform }: Registration) {
  const scope = scopeValues(scopeOf(pairing));
  const { rows: [{ number }] } = await db.query<{ number: number }>(`SELECT coalesce(max(display_number), 0) + 1 AS number
    FROM public.sync_devices WHERE (${scopeColumns}) = ($1, $2, $3, $4, $5, $6)`, scope);
  const deviceId = randomUUID();
  // A credential which another device already uses stays with that device.
  const { rowCount } = await db.query(`
    INSERT INTO public.sync_devices (${scopeColumns}, device_id, display_number, credential_digest, name, platform,
      registered_at, last_seen_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, clock_timestamp(), clock_timestamp(), ${deviceExpiry})
    ON CONFLICT (credential_digest) DO NOTHING`, [...scope, deviceId, number, credentialDigest, name, platform]);
  return rowCount ? deviceId : undefined;
}

async function reconnectDevice(db: PoolClient, deviceId: string, { credentialDigest, name, platform }: Registration) {
  await db.query("SELECT 1 FROM public.sync_devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
  const { rowCount } = await db.query(`
    UPDATE public.sync_devices SET credential_digest = $2, expires_at = ${deviceExpiry}, last_seen_at = clock_timestamp(),
      name = coalesce(name, $3), platform = coalesce(platform, $4)
    WHERE device_id = $1 AND revoked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.sync_devices other WHERE other.credential_digest = $2 AND other.device_id <> $1)`,
    [deviceId, credentialDigest, name, platform]);
  return rowCount ? deviceId : undefined;
}

/** Undefined for every code which does not register this credential. Callers must not tell the reasons apart. */
export async function registerDevice(pool: Pool, input: Registration): Promise<Registered | undefined> {
  const code = normalizeCode(input.code);
  if (!code) return undefined;
  const codeDigest = sha256(code);
  return transaction(pool, async db => {
    // Concurrent requests for one code queue here, and read its state only after the wait.
    const { rows: [named] } = await db.query<ScopeRow>(
      `SELECT ${scopeColumns} FROM public.device_pairings WHERE code_digest = $1 FOR UPDATE`, [codeDigest]);
    if (!named) return undefined;
    // A reconnected device brings its records back, which can change a candidate that is being registered.
    await lockCandidates(db, scopeKey(scopeOf(named)));
    const { rows: [pairing] } = await db.query<Pairing>(
      "SELECT * FROM public.device_pairings WHERE code_digest = $1 AND expires_at > clock_timestamp()", [codeDigest]);
    if (!pairing || (pairing.used_digest && !pairing.used_digest.equals(input.credentialDigest))) return undefined;
    let deviceId = pairing.device_id;
    if (!pairing.used_digest) {
      deviceId = (deviceId === null ? await addDevice(db, pairing, input) : await reconnectDevice(db, deviceId, input)) ?? null;
      if (deviceId === null) return undefined;
      await db.query("UPDATE public.device_pairings SET device_id = $2, used_digest = $3 WHERE code_digest = $1",
        [codeDigest, deviceId, input.credentialDigest]);
    }
    const { rows: [device] } = await db.query<{ display_number: number; expires_at: Date; received_through: string }>(`
      SELECT display_number, expires_at, received_through FROM public.sync_devices
      WHERE device_id = $1 AND credential_digest = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
      [deviceId, input.credentialDigest]);
    return device && { created: !pairing.used_digest, deviceId: deviceId!, number: device.display_number,
      expiresAt: wire(device.expires_at), receivedThrough: Number(device.received_through) };
  });
}
