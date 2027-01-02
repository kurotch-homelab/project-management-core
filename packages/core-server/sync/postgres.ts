import type { Pool } from "pg";
import { lockAuthorizedDevice, type AuthorizedDevice } from "./auth.ts";
import type { DeviceEvent } from "./batch.ts";
import { lockDeviceTurn, shareCandidates } from "./scope.ts";

export async function saveEvents(pool: Pool, device: AuthorizedDevice, events: DeviceEvent[]) {
  const { deviceId } = device;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockDeviceTurn(client, deviceId);
    await shareCandidates(client, deviceId);
    const previous = await lockAuthorizedDevice(client, device);
    if (previous === undefined) {
      await client.query("ROLLBACK");
      return "credentialExpired";
    }
    const args = [deviceId, events.map(e => e.position), events.map(e => e.eventId), events.map(e => e.start),
      events.map(e => e.end), events.map(e => e.workspace)];
    const incoming = `unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[])
      AS batch(position, event_id, captured_at, ended_at, workspace)`;
    await client.query(`
      INSERT INTO public.device_events (device_id, position, event_id, captured_at, ended_at, workspace)
      SELECT $1, position, event_id, captured_at, ended_at, workspace FROM ${incoming}
      ON CONFLICT DO NOTHING`, args);
    // Every submitted event must now exist, even those skipped by either unique constraint.
    const conflict = await client.query(`
      SELECT 1 FROM ${incoming} WHERE NOT EXISTS (
        SELECT 1 FROM public.device_events e WHERE e.device_id = $1
          AND (e.position, e.event_id, e.captured_at) = (batch.position, batch.event_id, batch.captured_at)
          AND (e.ended_at, e.workspace) IS NOT DISTINCT FROM (batch.ended_at, batch.workspace)
      ) LIMIT 1`, args);
    if (conflict.rowCount) {
      await client.query("ROLLBACK");
      return "eventConflict";
    }
    if (events.some(e => e.workspace !== null)) {
      await client.query(`
        INSERT INTO public.device_workspaces AS seen (device_id, workspace, first_capture, latest_capture)
        SELECT $1, workspace, min(captured_at COLLATE "C"), max(ended_at COLLATE "C")
        FROM ${incoming} WHERE workspace IS NOT NULL
        GROUP BY workspace
        ON CONFLICT (device_id, workspace) DO UPDATE SET
          first_capture = least(seen.first_capture, excluded.first_capture),
          latest_capture = greatest(seen.latest_capture, excluded.latest_capture)`, args);
    }
    const cursor = await client.query<{ position: string }>(`
      WITH RECURSIVE prefix(position) AS (
        VALUES ($2::bigint)
        UNION ALL
        SELECT e.position FROM prefix JOIN public.device_events e
          ON e.device_id = $1 AND e.position = prefix.position + 1
      ) SELECT max(position) AS position FROM prefix`, [deviceId, previous]);
    const through = cursor.rows[0].position;
    await client.query("UPDATE public.sync_devices SET received_through = $2, last_seen_at = clock_timestamp() WHERE device_id = $1",
      [deviceId, through]);
    await client.query("COMMIT");
    return Number(through);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
