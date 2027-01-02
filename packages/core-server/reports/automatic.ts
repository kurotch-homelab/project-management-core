import type { Pool } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { transaction } from "../database/index.ts";
import { reportMonths, type ReportConfiguration } from "./materials.ts";
import { routedMaterials, routedReports } from "./plan.ts";
import { lockPeriod, lockSetting, targetParams } from "./postgres.ts";
import { connect, hold, Lost, plan, release, retryMs, settle, takeNext, targetOf, working, type Cause, type Ticket, type Versions } from "./queue.ts";
import type { ReportSession } from "./routes.ts";
import { lockOwner, readRouting } from "./standing.ts";

/** Starting many at once would use up what the owner can spend on the AI that day. The rest follows on the next days. */
export const automaticDailyLimit = 20;

/** Automatic drafts are on, and were before the period was over. `due.until` is its end. */
const switchedOn = `a.enabled IS NOT FALSE AND due.until > greatest(e.enabled_at,a.enabled_at,g.first_at)`;
const switches = `LEFT JOIN public.report_automation a ON (a.scope,a.client_id,a.extension_id)=(e.scope,e.client_id,e.extension_id)
      JOIN (SELECT scope,min(first_at) AS first_at FROM public.report_generators GROUP BY scope) g ON g.scope=e.scope`;
/** Drafts started in the scope since midnight of that time. */
const startedToday = (scope: string, now: string, zone: string) => `(SELECT count(*) FROM public.report_jobs s
  WHERE s.scope=${scope} AND s.started_at >= date_trunc('day',${now} AT TIME ZONE ${zone}) AT TIME ZONE ${zone})`;
const drafted = (job: string) => `EXISTS (SELECT 1 FROM public.report_jobs d WHERE (d.scope,d.client_id,d.extension_id,d.period)=(${job}.scope,${job}.client_id,${job}.extension_id,${job}.period)
  AND d.state IN ('pending','completed'))`;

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
 * client, automatic drafts or the first writing device was turned on is left to the owner. Each period is planned as a
 * job of its own and follows the rules of the queue until it starts.
 */
export async function startDueReports(pool: Pool, providers: ReadonlyMap<string, { reports: ReportConfiguration }>, versions: Versions,
  resolve: () => Promise<ReportSession>, { limit = automaticDailyLimit, waitMs = 300_000, retryMs: firstRetryMs = retryMs, timeZone = "Asia/Tokyo" }: AutomaticOptions = {}) {
  await plan(pool, `SELECT e.scope,e.client_id,e.extension_id,due.period,e.version,at.now FROM (SELECT public.report_clock() AS now) at
    CROSS JOIN LATERAL public.report_periods(at.now,$1) due CROSS JOIN public.client_extensions e ${switches}
    WHERE e.enabled AND e.extension_id=ANY($2) AND ${switchedOn}`, [timeZone, [...providers.keys()]]);
  for (;;) {
    const past = await takeNext(pool, versions, "j.state='planned' AND NOT EXISTS (SELECT 1 FROM public.report_periods(at.now,$3) due WHERE due.period=j.period)", [timeZone], { ready: false });
    if (!past) break;
    await working(pool, past, () => settle(pool, past, { to: "skipped", reason: null }));
  }
  // Each period gets one look. What has to wait comes back in a later pass, however long this one takes, so it ends.
  const { rows: [{ now: begun }] } = await pool.query<{ now: string }>("SELECT public.report_clock()::text AS now");
  // Most of the time nothing is ready. The condition finds that out without asking the time record service.
  const sessions = new Map<string, ReportSession>();
  for (;;) {
    const ticket = await takeNext(pool, versions, `j.state='planned' AND j.next_attempt_at <= $5::timestamptz AND ${startedToday("j.scope", "at.now", "$3")} < $4 AND NOT ${drafted("j")}
      AND EXISTS (SELECT 1 FROM public.report_periods(at.now,$3) due JOIN public.client_extensions e ON (e.scope,e.client_id,e.extension_id)=(j.scope,j.client_id,j.extension_id) ${switches}
        WHERE due.period=j.period AND e.enabled AND ${switchedOn}
          AND (EXISTS (SELECT 1 FROM public.report_materials m WHERE m.scope=j.scope AND m.at>=due.first AND m.at<due.until AND m.text IS NOT NULL)
            OR length(j.period)=7 AND EXISTS (SELECT 1 FROM public.report_originals o WHERE (o.scope,o.client_id,o.extension_id)=(j.scope,j.client_id,j.extension_id)
              AND length(o.period)=10 AND left(o.period,7)=j.period)))`, [timeZone, limit, begun]);
    if (!ticket) return;
    const passed = new Set<Cause>();
    try {
      let session = sessions.get(ticket.scope);
      if (!session) {
        session = await connect(pool, versions, ticket.scope, resolve, owner => extensionScopeKey(owner.scope), firstRetryMs);
        sessions.set(ticket.scope, session);
      }
      if (!await start(ticket, session, passed)) await settle(pool, ticket, { to: "wait", ms: waitMs });
    } catch (error) {
      // The owner turned it off or changed the connection just now, or the extension or the database failed.
      sessions.delete(ticket.scope);
      await release(pool, ticket, error, passed, firstRetryMs);
    }
  }

  /** False if it is not ready. Everything that depends on the time uses the one that is read after the locks. */
  async function start(ticket: Ticket, session: ReportSession, passed: Set<Cause>) {
    const target = targetOf(ticket), { reports } = providers.get(target.extensionId)!;
    const key = targetParams(target);
    if (!session.clients.some(client => client.id === target.clientId)) return false;
    return transaction(pool, async db => {
      await lockOwner(db, session.scope);
      const version = await lockSetting(db, target);
      if (!await hold(db, ticket)) throw new Lost();
      await lockPeriod(db, target);
      // Servers that start different reports at once still count together.
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [target.scope]);
      const { rows: [at] } = await db.query<{ now: string; on: boolean; full: boolean; drafted: boolean }>(`WITH at AS MATERIALIZED (SELECT public.report_clock() AS now),
          job AS (SELECT $1::text AS scope,$2::text AS client_id,$3::text AS extension_id,$4::text AS period)
        SELECT at.now::text AS now,${startedToday("$1", "at.now", "$5")} >= $6 AS full,${drafted("job")} AS drafted,
          EXISTS (SELECT 1 FROM public.report_periods(at.now,$5) due JOIN public.client_extensions e ON (e.scope,e.client_id,e.extension_id)=($1,$2,$3) ${switches}
            WHERE due.period=$4 AND ${switchedOn}) AS on FROM at, job`, [...key, timeZone, limit]);
      const months = reportMonths(reports, session.scope, target.clientId);
      passed.add("extension");
      if (!at.on || at.full || at.drafted || !months.includes(target.period.slice(0, 7))) return false;
      const routing = await readRouting(db, session.scope, new Set(session.projects.map(project => project.id)));
      const { used } = await routedMaterials(db, target.scope, target.clientId, target.period, timeZone, routing);
      if (!used.length && !(target.period.length === 7 && (await routedReports(db, target, target.period, routing, months)).length)) return false;
      // A device that was off all night is still sending. Wait until its materials have settled.
      const latest = Math.max(0, ...used.map(material => material.receivedAt.getTime()));
      const { rows: [{ settled }] } = await db.query<{ settled: boolean }>("SELECT to_timestamp($1::float8/1000) <= $2::timestamptz - interval '10 minutes' AS settled", [latest, at.now]);
      if (!settled) return false;
      session.check();
      await settle(db, ticket, { to: "start", version, at: at.now });
      return true;
    });
  }
}
