import type { Pool } from "pg";
import { lockCandidates, scopeColumns, scopeKey, scopeValues, type OwnerScope } from "./scope.ts";
import { transaction } from "./transaction.ts";
import type { Platform } from "./pairing.ts";

export interface Device {
  deviceId: string;
  number: number;
  name: string | null;
  platform: Platform | null;
  registeredAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
  latestCapture: string | null;
  appVersion: string | null;
  pending: number | null;
}

interface Row {
  device_id: string; display_number: number; name: string | null; platform: Platform | null;
  registered_at: Date | null; expires_at: Date | null; revoked_at: Date | null; last_seen_at: Date | null;
  latest_capture: string | null; app_version: string | null; pending: string | null;
}

const owned = `(${scopeColumns}) = ($1, $2, $3, $4, $5, $6)`;
const wire = (instant: Date | null) => instant && instant.toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * SQL for the end of the latest contiguous capture of device `d`, among those that began by `until`.
 * An interval lasts up to 24 hours, so none that began a day before the last one can end later.
 */
export function latestCaptureSql(until: string) {
  // PostgreSQL cannot calculate with years before its AD era, so those few begin at the first event.
  return `(
    SELECT max(coalesce(e.ended_at, e.captured_at COLLATE "C")) FROM public.device_events e
    WHERE e.device_id = d.device_id AND e.position <= d.received_through AND e.captured_at COLLATE "C" <= ${until}
      AND e.captured_at COLLATE "C" >= (
        SELECT CASE WHEN last.start < '0002' THEN '' ELSE
          to_char(last.start::timestamptz AT TIME ZONE 'UTC' - interval '24 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END
        FROM (
          SELECT max(l.captured_at COLLATE "C") AS start FROM public.device_events l
          WHERE l.device_id = d.device_id AND l.position <= d.received_through AND l.captured_at COLLATE "C" <= ${until}
        ) last
      )
  )`;
}

export async function listDevices(pool: Pool, scope: OwnerScope): Promise<Device[]> {
  const now = wire(new Date())!;
  const { rows } = await pool.query<Row>(`
    SELECT device_id, display_number, name, platform, registered_at, expires_at, revoked_at, last_seen_at, app_version, pending,
      ${latestCaptureSql("$7")} AS latest_capture
    FROM public.sync_devices d WHERE ${owned} ORDER BY display_number`, [...scopeValues(scope), now]);
  return rows.map(row => ({
    deviceId: row.device_id, number: row.display_number, name: row.name, platform: row.platform,
    registeredAt: wire(row.registered_at), expiresAt: wire(row.expires_at), revokedAt: wire(row.revoked_at),
    lastSeenAt: wire(row.last_seen_at),
    latestCapture: row.latest_capture !== null && row.latest_capture > now ? now : row.latest_capture,
    appVersion: row.app_version, pending: row.pending === null ? null : Number(row.pending),
  }));
}

export async function renameDevice(pool: Pool, scope: OwnerScope, deviceId: string, name: string) {
  const { rowCount } = await pool.query(`UPDATE public.sync_devices SET name = $8 WHERE ${owned} AND device_id = $7`,
    [...scopeValues(scope), deviceId, name]);
  return rowCount === 1;
}

/** Waits for a batch being saved, then refuses every later one. Repeating it keeps the first time. */
export async function revokeDevice(pool: Pool, scope: OwnerScope, deviceId: string) {
  return await transaction(pool, async db => {
    await lockCandidates(db, scopeKey(scope));
    const { rowCount } = await db.query(`UPDATE public.sync_devices SET revoked_at = coalesce(revoked_at, clock_timestamp())
      WHERE ${owned} AND device_id = $7`, [...scopeValues(scope), deviceId]);
    return rowCount === 1;
  }) ?? false;
}
