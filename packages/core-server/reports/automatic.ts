import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { transaction } from "../sync/transaction.ts";
import { reportMonths, type ReportConfiguration } from "./materials.ts";
import { periodRange, routedMaterials, routedReports } from "./plan.ts";
import { lockPeriod, lockSetting, targetParams, type ReportTarget } from "./postgres.ts";
import { isDue, later, outcome, refused, retryMs } from "./queue.ts";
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
    "SELECT count(*)::int AS count FROM public.report_automatic_periods WHERE scope=$1 AND started_at>=$2", [scope, new Date(midnight)]);
  return count;
}

export interface AutomaticOptions {
  /** Drafts started per day. */
  limit?: number;
  /** How long a period waits that is not ready yet, which is no failure. */
  waitMs?: number;
  /** The first wait after a failure. */
  retryMs?: number;
  timeZone?: string;
}

/**
 * Starts each due report once, if it has materials and nobody has made a draft yet. A period that ended before the
 * client, automatic drafts or the first writing device was turned on is left to the owner. The periods wait in a table
 * by the rules of the queue, so one that fails or is not ready never keeps the others from starting.
 */
export async function startDueReports(pool: Pool, providers: ReadonlyMap<string, { reports: ReportConfiguration }>,
  resolve: () => Promise<ReportSession>, now: Date, { limit = automaticDailyLimit, waitMs = 300_000, retryMs: firstRetryMs = retryMs, timeZone = "Asia/Tokyo" }: AutomaticOptions = {}) {
  const periods = duePeriods(now, timeZone);
  const ranges = periods.map(period => periodRange(period, timeZone));
  const due = [periods, ranges.map(r => r.from), ranges.map(r => r.until)];
  await pool.query("DELETE FROM public.report_automatic_periods WHERE started_at IS NULL AND NOT (period=ANY($1))", [periods]);
  await pool.query(`INSERT INTO public.report_automatic_periods (scope,client_id,extension_id,period,next_attempt_at)
    SELECT e.scope,e.client_id,e.extension_id,due.period,now()
    FROM public.client_extensions e CROSS JOIN unnest($1::text[],$2::timestamptz[],$3::timestamptz[]) AS due(period,first,until) ${switches}
    WHERE e.enabled AND e.extension_id=ANY($4) AND ${switchedOn} ON CONFLICT DO NOTHING`, [...due, [...providers.keys()]]);
  // Most of the time nothing is ready. Find that out without asking the time record service.
  const { rows } = await pool.query<{ scope: string; client_id: string; extension_id: string; period: string; version: number }>(`
    SELECT p.scope,p.client_id,p.extension_id,p.period,e.version FROM public.report_automatic_periods p
      JOIN unnest($1::text[],$2::timestamptz[],$3::timestamptz[]) AS due(period,first,until) USING (period)
      JOIN public.client_extensions e USING (scope,client_id,extension_id) ${switches}
    WHERE p.started_at IS NULL AND p.${isDue} AND e.enabled AND e.extension_id=ANY($4) AND ${switchedOn}
      AND NOT EXISTS (SELECT 1 FROM public.report_jobs j WHERE (j.scope,j.client_id,j.extension_id,j.period)=(p.scope,p.client_id,p.extension_id,p.period)
        AND j.state IN ('pending','completed'))
      AND (EXISTS (SELECT 1 FROM public.report_materials m WHERE m.scope=p.scope AND m.at>=due.first AND m.at<due.until AND m.text IS NOT NULL)
        OR length(p.period)=7 AND EXISTS (SELECT 1 FROM public.report_originals o WHERE (o.scope,o.client_id,o.extension_id)=(p.scope,p.client_id,p.extension_id)
          AND length(o.period)=10 AND left(o.period,7)=p.period))
    ORDER BY p.next_attempt_at,length(p.period) DESC,p.period,p.client_id,p.extension_id`, [...due, [...providers.keys()]]);
  if (!rows.length) return;
  const full = new Set<string>();
  for (const scope of new Set(rows.map(row => row.scope))) if (await startedToday(pool, scope, now, timeZone) >= limit) full.add(scope);
  if (rows.every(row => full.has(row.scope))) return;
  const session = await resolve();
  const scope = extensionScopeKey(session.scope);
  for (const row of rows) {
    if (row.scope !== scope) continue;
    const target: ReportTarget = { scope: row.scope, clientId: row.client_id, extensionId: row.extension_id, period: row.period };
    const wait = (sql: string, reason: string | null) => pool.query(`UPDATE public.report_automatic_periods SET reason=$5,${sql}
      WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4 AND started_at IS NULL`, [...targetParams(target), reason]);
    const notReady = `next_attempt_at=clock_timestamp()+${Math.round(waitMs)}*interval '1 millisecond'`;
    try {
      const result = await start(target, row.version, session);
      if (result === "full") return;
      if (result === "notReady") await wait(notReady, null);
    } catch (error) {
      // The owner turned it off or changed the connection just now, or the extension or the database failed.
      const result = outcome(error, 0);
      if (refused(error)) await wait(notReady, null);
      else await wait(later(firstRetryMs), result.reason);
    }
  }

  async function start(target: ReportTarget, version: number, session: ReportSession) {
    const { reports } = providers.get(target.extensionId)!;
    const key = targetParams(target);
    const granted = () => reportMonths(reports, session.scope, target.clientId);
    if (!session.clients.some(client => client.id === target.clientId)) return "notReady";
    return await transaction(pool, async db => {
      await lockOwner(db, session.scope);
      if (await lockSetting(db, target) !== version) return undefined;
      await lockPeriod(db, target);
      // The owner can have turned it off while this waited.
      const { rowCount: on } = await db.query(`SELECT 1 FROM public.client_extensions e CROSS JOIN (SELECT $4::timestamptz AS until) due ${switches}
        WHERE e.scope=$1 AND e.client_id=$2 AND e.extension_id=$3 AND e.enabled AND ${switchedOn}`, [...key.slice(0, 3), periodRange(target.period, timeZone).until]);
      const months = granted();
      if (!on || !months.includes(target.period.slice(0, 7))) return undefined;
      const routing = await readRouting(db, session.scope, new Set(session.projects.map(project => project.id)));
      const { used } = await routedMaterials(db, target.scope, target.clientId, target.period, timeZone, routing);
      if (!used.length && !(target.period.length === 7 && (await routedReports(db, target, target.period, routing, months)).length)) return undefined;
      // A device that was off all night is still sending. Wait until its materials have settled.
      const latest = Math.max(0, ...used.map(material => material.receivedAt.getTime()));
      const { rows: [{ settled }] } = await db.query<{ settled: boolean }>("SELECT $1::timestamptz <= clock_timestamp() - interval '10 minutes' AS settled", [new Date(latest)]);
      if (!settled) return undefined;
      const { rowCount: drafts } = await db.query(`SELECT 1 FROM public.report_jobs WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4
        AND state IN ('pending','completed') LIMIT 1`, key);
      if (drafts) return undefined;
      // Servers that start different reports at once still count together.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [target.scope]);
      if (await startedToday(db, target.scope, now, timeZone) >= limit) return "full" as const;
      const { rowCount: first } = await db.query(`UPDATE public.report_automatic_periods SET started_at=$5,reason=NULL
        WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4 AND started_at IS NULL`, [...key, now]);
      if (!first) return undefined;
      session.check();
      await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version,method,origin)
        VALUES ($1,$2,$3,$4,$5,$6,'ai','auto')`, [...key, randomUUID(), version]);
      return "started" as const;
    }) ?? "notReady";
  }
}
