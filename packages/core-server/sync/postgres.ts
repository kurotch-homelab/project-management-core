import type { Pool, PoolClient } from "pg";
import type { DeviceEvent } from "./batch.ts";

const activeDevice = `
  SELECT device_id, received_through FROM public.sync_devices
  WHERE credential_digest = $1 AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > clock_timestamp())`;

export async function authorizedDevice(pool: Pool, digest: Buffer): Promise<string | undefined> {
  const { rows } = await pool.query<{ device_id: string }>(activeDevice, [digest]);
  return rows[0]?.device_id;
}

// Caller holds this transaction through the event writes and receipt update.
async function lockAuthorizedDevice(client: PoolClient, deviceId: string, digest: Buffer): Promise<string | undefined> {
  const locked = await client.query("SELECT 1 FROM public.sync_devices WHERE device_id = $1 FOR UPDATE", [deviceId]);
  if (!locked.rowCount) return undefined;
  // A separate statement evaluates the DB clock after any lock wait has finished.
  const { rows } = await client.query<{ received_through: string }>(
    activeDevice + " AND device_id = $2", [digest, deviceId]);
  return rows[0]?.received_through;
}

export async function saveEvents(pool: Pool, digest: Buffer, deviceId: string, events: DeviceEvent[]) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const previous = await lockAuthorizedDevice(client, deviceId, digest);
    if (previous === undefined) {
      await client.query("ROLLBACK");
      return "credentialExpired";
    }
    const args = [deviceId, events.map(e => e.position), events.map(e => e.eventId), events.map(e => e.capturedAt)];
    const incoming = "unnest($2::bigint[], $3::text[], $4::text[]) AS batch(position, event_id, captured_at)";
    await client.query(`
      INSERT INTO public.device_events (device_id, position, event_id, captured_at)
      SELECT $1, position, event_id, captured_at FROM ${incoming}
      ON CONFLICT DO NOTHING`, args);
    // Every submitted triple must now exist, even those skipped by either unique constraint.
    const conflict = await client.query(`
      SELECT 1 FROM ${incoming} WHERE NOT EXISTS (
        SELECT 1 FROM public.device_events e WHERE e.device_id = $1
          AND (e.position, e.event_id, e.captured_at) = (batch.position, batch.event_id, batch.captured_at)
      ) LIMIT 1`, args);
    if (conflict.rowCount) {
      await client.query("ROLLBACK");
      return "eventConflict";
    }
    const cursor = await client.query<{ position: string }>(`
      WITH RECURSIVE prefix(position) AS (
        VALUES ($2::bigint)
        UNION ALL
        SELECT e.position FROM prefix JOIN public.device_events e
          ON e.device_id = $1 AND e.position = prefix.position + 1
      ) SELECT max(position) AS position FROM prefix`, [deviceId, previous]);
    const through = cursor.rows[0].position;
    if (through !== previous) {
      await client.query("UPDATE public.sync_devices SET received_through = $2 WHERE device_id = $1", [deviceId, through]);
    }
    await client.query("COMMIT");
    return Number(through);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
