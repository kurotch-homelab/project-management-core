import { Temporal } from "@js-temporal/polyfill";
import { bridgeSeconds, type WorkspaceChoice, type WorkspaceInterval } from "@project-management/domain/candidates";
import { summaryCalendar, summaryRange, type TimeContext } from "@project-management/domain/time";
import type { Pool, PoolClient } from "pg";
import { latestCaptureSql } from "./devices.ts";
import type { Platform } from "./pairing.ts";
import { scopeColumns, scopeValues } from "./scope.ts";

export interface DeviceStatus {
  number: number;
  /** For the owner's own screen only. A connected app gets totals and never a device. */
  name: string | null;
  platform: Platform | null;
  registeredAt: string | null;
  latestCapture: string | null;
  lagSeconds: number | null;
}

export interface ScopedActivity {
  status: "available" | "unconnected";
  devices: DeviceStatus[];
  /** Version 1 samples inside the range. */
  intervals: { start: string; end: string }[];
  /** Version 2 intervals of the range and of the time around it which bridging can depend on. */
  workspaceIntervals?: WorkspaceInterval[];
  workspaces?: WorkspaceChoice[];
}

interface DeviceRow {
  display_number: number;
  name: string | null;
  platform: Platform | null;
  registered_at: Date | null;
  latest_capture: string | null;
  captures: string | null;
  choices: WorkspaceChoice[] | null;
}

const wire = (epochMilliseconds: number) => new Date(epochMilliseconds).toISOString().replace(".000Z", "Z");
const day = 24 * 60 * 60 * 1000;

export async function readScopedActivity(pool: Pool | PoolClient | null, owner: { issuer: string; subject: string; userId: string },
  context: TimeContext, range = summaryRange(summaryCalendar(context))): Promise<ScopedActivity> {
  if (!pool) return { status: "unconnected", devices: [], intervals: [] };
  const from = Temporal.PlainDate.from(range.startDate).toZonedDateTime(context.timeZone).toInstant();
  const until = Temporal.PlainDate.from(range.endDateExclusive).toZonedDateTime(context.timeZone).toInstant();
  const snapshot = Temporal.Instant.from(context.asOf).toString();
  const scope = scopeValues({ ...owner, connectionId: context.connectionId, organizationId: context.organizationId, memberId: context.memberId });
  // Every day is calculated by itself, so only a bridge can reach over the ends of the range.
  // An interval lasts up to a day. One that ends within a bridge before the range began up to a day earlier.
  const near = (bridgeSeconds + 1) * 1000;
  const nearby = [wire(from.epochMilliseconds - near - day), wire(until.epochMilliseconds + near).replace(/^\+/, "~")];
  // One statement observes the same registration, contiguous receipt, events and choices throughout.
  // UTC second strings use the wire format, including years before PostgreSQL's AD era. No workspace has control characters.
  const { rows } = await pool.query<DeviceRow>(`
    SELECT d.display_number, d.name, d.platform, d.registered_at, ${latestCaptureSql("$7")} AS latest_capture, (
      SELECT string_agg(concat_ws(E'\\t', e.captured_at, e.ended_at, e.workspace), E'\\n' ORDER BY e.captured_at COLLATE "C")
      FROM public.device_events e
      WHERE e.device_id = d.device_id AND e.position <= d.received_through
        AND e.captured_at COLLATE "C" >= $8 AND e.captured_at COLLATE "C" < $7 AND e.captured_at COLLATE "C" < $9
    ) AS captures, (
      SELECT json_agg(json_build_object('workspace', a.workspace, 'projectId', a.project_id, 'excluded', a.excluded))
      FROM public.workspace_assignments a WHERE (${scopeColumns.replace(/\w+/g, "a.$&")}) = ($1, $2, $3, $4, $5, $6)
    ) AS choices
    FROM public.sync_devices d
    WHERE (${scopeColumns.replace(/\w+/g, "d.$&")}) = ($1, $2, $3, $4, $5, $6)
      AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > statement_timestamp())
    ORDER BY d.display_number`, [...scope, snapshot, ...nearby]);
  const devices = rows.map(({ display_number: number, name, platform, registered_at: registered, latest_capture: latest }) => {
    const latestCapture = latest !== null && latest > snapshot ? snapshot : latest;
    return { number, name, platform, registeredAt: registered && wire(Math.floor(registered.getTime() / 1000) * 1000), latestCapture,
      lagSeconds: latestCapture === null ? null : (Date.parse(context.asOf) - Date.parse(latestCapture)) / 1000 };
  });
  // v1 samples one second. Compress contiguous seconds per device before the
  // domain combines devices and subtracts registered time. Never fill gaps.
  const intervals: ScopedActivity["intervals"] = [];
  const workspaceIntervals: WorkspaceInterval[] = [];
  const first = from.toString(), last = until.toString();
  for (const row of rows) {
    let previous: { start: string; end: string } | undefined;
    for (const line of row.captures?.split("\n") ?? []) {
      const [start, ended, workspace] = line.split("\t");
      if (workspace !== undefined) {
        workspaceIntervals.push({ start, end: ended, workspace });
        continue;
      }
      if (start < first || start >= last) continue;
      const end = wire(Date.parse(start) + 1000);
      if (previous?.end === start) previous.end = end;
      else if (previous?.end !== end) {
        previous = { start, end };
        intervals.push(previous);
      }
    }
  }
  return { status: devices.length ? "available" : "unconnected", devices, intervals, workspaceIntervals, workspaces: rows[0]?.choices ?? [] };
}
