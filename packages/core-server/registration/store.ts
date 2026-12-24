import type { Pool } from "pg";
import type { ProjectScope } from "../projects/history.ts";

export interface Interval { start: string; end: string }
export type State = "pending" | "confirmed";

export function registrationStore(pool: Pool) {
  return {
    async pending(key: string) {
      const { rows } = await pool.query<{ start: Date; end: Date; projectId: string; clientId: string }>(
        `SELECT starts_at AS start, ends_at AS "end", project_id AS "projectId", client_id AS "clientId"
         FROM public.candidate_registrations WHERE scope_key=$1 AND state='pending' ORDER BY starts_at DESC`, [key]);
      return rows.map(row => ({ ...row,
        start: row.start.toISOString().replace(".000Z", "Z"), end: row.end.toISOString().replace(".000Z", "Z"),
      }));
    },
    async previous(key: string, interval: Interval): Promise<State | undefined> {
      const { rows } = await pool.query<{ state: State }>(
        `SELECT state FROM public.candidate_registrations WHERE scope_key=$1 AND starts_at<$3 AND ends_at>$2
         ORDER BY state DESC LIMIT 1`, [key, interval.start, interval.end]);
      return rows[0]?.state;
    },
    async reserve(key: string, scope: ProjectScope, interval: Interval, project: { id: string; version: number; clientId: string },
      check: () => void) {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SET LOCAL lock_timeout = '5s'");
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
        // Hold the reviewed membership revision through the durable reservation.
        const history = await db.query(`SELECT version FROM public.project_history WHERE
          (connection_id,organization_id,user_id,member_id,project_id)=($1,$2,$3,$4,$5) FOR SHARE`,
          [scope.connectionId, scope.organizationId, scope.userId, scope.memberId, project.id]);
        const args = [key, interval.start, interval.end, project.id, project.clientId];
        const inserted = Number(history.rows[0]?.version) === project.version && await db.query(
          `INSERT INTO public.candidate_registrations (scope_key,starts_at,ends_at,project_id,client_id)
           SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (
             SELECT 1 FROM public.candidate_registrations WHERE scope_key=$1 AND starts_at<$3 AND ends_at>$2)`, args);
        check();
        await db.query("COMMIT");
        return inserted && inserted.rowCount === 1;
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally { db.release(); }
    },
    async confirm(key: string, interval: Interval) {
      await pool.query(`UPDATE public.candidate_registrations SET state='confirmed'
        WHERE scope_key=$1 AND starts_at=$2 AND ends_at=$3`, [key, interval.start, interval.end]);
    },
  };
}
