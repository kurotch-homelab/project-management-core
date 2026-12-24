import { Temporal } from "@js-temporal/polyfill";
import { summaryCalendar, summaryRange, type TimeContext } from "@project-management/domain/time";
import type { Pool } from "pg";

export interface DeviceStatus {
  number: number;
  latestCapture: string | null;
  lagSeconds: number | null;
}

export interface ScopedActivity {
  status: "available" | "unconnected";
  devices: DeviceStatus[];
  intervals: { start: string; end: string }[];
}

interface DeviceRow {
  display_number: number;
  latest_capture: string | null;
  captures: string[];
}

export async function readScopedActivity(pool: Pool | null, owner: { issuer: string; subject: string; userId: string },
  context: TimeContext, range = summaryRange(summaryCalendar(context))): Promise<ScopedActivity> {
  if (!pool) return { status: "unconnected", devices: [], intervals: [] };
  const from = Temporal.PlainDate.from(range.startDate).toZonedDateTime(context.timeZone).toInstant().toString();
  const until = Temporal.PlainDate.from(range.endDateExclusive).toZonedDateTime(context.timeZone).toInstant().toString();
  const snapshot = Temporal.Instant.from(context.asOf).toString();
  // One statement observes the same registration, contiguous receipt and events throughout.
  // UTC second strings use the wire format, including years before PostgreSQL's AD era.
  const { rows } = await pool.query<DeviceRow>(`
    SELECT d.display_number, (
      SELECT max(e.captured_at COLLATE "C") FROM public.device_events e
      WHERE e.device_id = d.device_id AND e.position <= d.received_through AND e.captured_at COLLATE "C" <= $8
    ) AS latest_capture, ARRAY(
      SELECT DISTINCT e.captured_at COLLATE "C" FROM public.device_events e
      WHERE e.device_id = d.device_id AND e.position <= d.received_through
        AND e.captured_at COLLATE "C" >= $7 AND e.captured_at COLLATE "C" < $8 AND e.captured_at COLLATE "C" < $9
      ORDER BY 1
    ) AS captures
    FROM public.sync_devices d
    WHERE (d.owner_issuer, d.owner_subject, d.connection_id, d.organization_id, d.user_id, d.member_id)
        = ($1, $2, $3, $4, $5, $6)
      AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > statement_timestamp())
    ORDER BY d.display_number`, [owner.issuer, owner.subject, context.connectionId, context.organizationId,
      owner.userId, context.memberId, from, snapshot, until]);
  const devices = rows.map(({ display_number: number, latest_capture: latestCapture }) => ({
    number, latestCapture, lagSeconds: latestCapture === null ? null : (Date.parse(context.asOf) - Date.parse(latestCapture)) / 1000,
  }));
  // v1 samples one second. Compress contiguous seconds per device before the
  // domain combines devices and subtracts registered time. Never fill gaps.
  const intervals: ScopedActivity["intervals"] = [];
  for (const row of rows) {
    let previous: { start: string; end: string } | undefined;
    for (const start of row.captures) {
      const end = new Date(Date.parse(start) + 1000).toISOString().replace(".000Z", "Z");
      if (previous?.end === start) previous.end = end;
      else {
        previous = { start, end };
        intervals.push(previous);
      }
    }
  }
  return { status: devices.length ? "available" : "unconnected", devices, intervals };
}
