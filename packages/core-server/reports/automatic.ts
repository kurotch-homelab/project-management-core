import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { transaction } from "../sync/transaction.ts";
import { reportMonths, type ReportConfiguration } from "./materials.ts";
import { periodRange, routedMaterials, routedReports } from "./plan.ts";
import { lockPeriod, lockSetting, refused, targetParams, type ReportTarget } from "./postgres.ts";
import type { ReportSession } from "./routes.ts";
import { lockOwner, readRouting } from "./standing.ts";

const startHour = 5;
const catchUpDays = 7;
/** Starting many at once would use up what the owner can spend on the AI that day. The rest follows on the next days. */
export const automaticDailyLimit = 20;

/**
 * The finished periods to start by now. A day is due at 05:00 on the next one, a month at 05:00 on the first.
 * After an interruption the last seven days are made up for, oldest first, and a month within its first seven days.
 */
export function duePeriods(now: Date, timeZone: string) {
  const local = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone);
  const today = local.hour < startHour ? local.toPlainDate().subtract({ days: 1 }) : local.toPlainDate();
  const periods: string[] = [];
  for (let days = catchUpDays; days >= 1; days--) periods.push(today.subtract({ days }).toString());
  if (today.day <= catchUpDays) periods.push(today.subtract({ months: 1 }).toString().slice(0, 7));
  return periods;
}

/** Automatic drafts are on, and were before the period was over. `due.until` is its end. */
const switchedOn = `a.enabled IS NOT FALSE AND due.until > greatest(e.enabled_at,a.enabled_at,g.first_at)`;
const switches = `LEFT JOIN public.report_automation a ON (a.scope,a.client_id,a.extension_id)=(e.scope,e.client_id,e.extension_id)
      JOIN (SELECT scope,min(first_at) AS first_at FROM public.report_generators GROUP BY scope) g ON g.scope=e.scope`;

/** Started in this scope since midnight. */
async function startedToday(db: Pool | PoolClient, scope: string, now: Date, timeZone: string) {
  const midnight = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(timeZone).startOfDay().epochMilliseconds;
  const { rows: [{ count }] } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.report_automatic_periods WHERE scope=$1 AND created_at>=$2", [scope, new Date(midnight)]);
  return count;
}

/**
 * Starts each due report once, if it has materials and nobody has made a draft yet. A period that ended
 * before the client, automatic drafts or the first writing device was turned on is left to the owner.
 */
export async function startDueReports(pool: Pool, providers: ReadonlyMap<string, { reports: ReportConfiguration }>,
  resolve: () => Promise<ReportSession>, now: Date, limit = automaticDailyLimit, timeZone = "Asia/Tokyo") {
  const periods = duePeriods(now, timeZone);
  const ranges = periods.map(period => periodRange(period, timeZone));
  // Most of the time nothing is due. Find that out without asking the time record service.
  const { rows } = await pool.query<{ scope: string; client_id: string; extension_id: string; period: string; version: number }>(`
    SELECT e.scope,e.client_id,e.extension_id,e.version,due.period
    FROM public.client_extensions e CROSS JOIN unnest($1::text[],$2::timestamptz[],$3::timestamptz[]) WITH ORDINALITY AS due(period,first,until,turn)
      ${switches}
    WHERE e.enabled AND e.extension_id=ANY($4) AND ${switchedOn}
      AND NOT EXISTS (SELECT 1 FROM public.report_automatic_periods p
        WHERE (p.scope,p.client_id,p.extension_id,p.period)=(e.scope,e.client_id,e.extension_id,due.period))
      AND NOT EXISTS (SELECT 1 FROM public.report_jobs j WHERE (j.scope,j.client_id,j.extension_id,j.period)=(e.scope,e.client_id,e.extension_id,due.period)
        AND j.state IN ('pending','completed'))
      AND (EXISTS (SELECT 1 FROM public.report_materials m WHERE m.scope=e.scope AND m.at>=due.first AND m.at<due.until AND m.text IS NOT NULL)
        OR length(due.period)=7 AND EXISTS (SELECT 1 FROM public.report_originals o WHERE (o.scope,o.client_id,o.extension_id)=(e.scope,e.client_id,e.extension_id)
          AND length(o.period)=10 AND left(o.period,7)=due.period))
    ORDER BY due.turn,e.client_id,e.extension_id`, [periods, ranges.map(r => r.from), ranges.map(r => r.until), [...providers.keys()]]);
  const counts = new Map<string, number>();
  for (const { scope } of rows) if (!counts.has(scope)) counts.set(scope, await startedToday(pool, scope, now, timeZone));
  if (!rows.some(row => counts.get(row.scope)! < limit)) return;
  const session = await resolve();
  const scope = extensionScopeKey(session.scope);
  for (const row of rows) {
    const { reports } = providers.get(row.extension_id)!;
    const target: ReportTarget = { scope: row.scope, clientId: row.client_id, extensionId: row.extension_id, period: row.period };
    const granted = () => reportMonths(reports, session.scope, row.client_id);
    if (row.scope !== scope || !session.clients.some(client => client.id === row.client_id) || !granted().includes(row.period.slice(0, 7))) continue;
    try {
      await transaction(pool, async db => {
        await lockOwner(db, session.scope);
        if (await lockSetting(db, target) !== row.version) return undefined;
        await lockPeriod(db, target);
        // The owner can have turned it off while this waited.
        const { rowCount: on } = await db.query(`SELECT 1 FROM public.client_extensions e CROSS JOIN (SELECT $4::timestamptz AS until) due ${switches}
          WHERE e.scope=$1 AND e.client_id=$2 AND e.extension_id=$3 AND e.enabled AND ${switchedOn}`,
        [row.scope, row.client_id, row.extension_id, periodRange(row.period, timeZone).until]);
        const months = granted();
        if (!on || !months.includes(row.period.slice(0, 7))) return undefined;
        const routing = await readRouting(db, session.scope, new Set(session.projects.map(project => project.id)));
        const { used } = await routedMaterials(db, row.scope, row.client_id, row.period, timeZone, routing);
        if (!used.length && !(row.period.length === 7 && (await routedReports(db, target, row.period, routing, months)).length)) return undefined;
        // A device that was off all night is still sending. Wait until its materials have settled.
        const latest = Math.max(0, ...used.map(material => material.receivedAt.getTime()));
        const { rows: [{ settled }] } = await db.query<{ settled: boolean }>("SELECT $1::timestamptz <= clock_timestamp() - interval '10 minutes' AS settled", [new Date(latest)]);
        if (!settled) return undefined;
        const { rowCount: drafts } = await db.query(`SELECT 1 FROM public.report_jobs WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4
          AND state IN ('pending','completed') LIMIT 1`, targetParams(target));
        if (drafts) return undefined;
        // Servers that start different reports at once still count together.
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [row.scope]);
        if (await startedToday(db, row.scope, now, timeZone) >= limit) return undefined;
        const { rowCount: first } = await db.query(`INSERT INTO public.report_automatic_periods (scope,client_id,extension_id,period,created_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...targetParams(target), now]);
        if (!first) return undefined;
        session.check();
        await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version,method,origin)
          VALUES ($1,$2,$3,$4,$5,$6,'ai','auto')`, [...targetParams(target), randomUUID(), row.version]);
        return true;
      });
    } catch (error) {
      // The owner turned it off or changed the connection just now.
      if (!refused(error)) throw error;
    }
  }
}
