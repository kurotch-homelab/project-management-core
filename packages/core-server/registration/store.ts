import type { Pool, PoolClient } from "pg";
import type { ProjectScope } from "../projects/history.ts";
import { lockCandidates } from "../sync/scope.ts";

export interface Interval { start: string; end: string }
interface ReviewedProject { id: string; version: number; clientId: string }
interface Previous {
  state: "pending" | "confirmed";
  exact: boolean;
  projectId: string;
  clientId: string;
  entryId: string | null;
  version: string | null;
}

export function registrationStore(pool: Pool) {
  // Serialize overlapping reservations and hold the reviewed history through each commit.
  async function withReviewedProject(key: string, scope: ProjectScope, project: ReviewedProject,
    check: () => void, write: (db: PoolClient) => Promise<boolean>) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SET LOCAL lock_timeout = '5s'");
      await lockCandidates(db, key);
      const history = await db.query(`SELECT version FROM public.project_history WHERE
        (connection_id,organization_id,user_id,member_id,project_id)=($1,$2,$3,$4,$5) FOR SHARE`,
        [scope.connectionId, scope.organizationId, scope.userId, scope.memberId, project.id]);
      const applied = Number(history.rows[0]?.version) === project.version && await write(db);
      check();
      await db.query("COMMIT");
      return applied;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  }

  return {
    async pending(key: string) {
      const { rows } = await pool.query<{ start: Date; end: Date; projectId: string; clientId: string }>(
        `SELECT starts_at AS start, ends_at AS "end", project_id AS "projectId", client_id AS "clientId"
         FROM public.candidate_registrations WHERE scope_key=$1 AND state='pending' ORDER BY starts_at DESC`, [key]);
      return rows.map(row => ({ ...row,
        start: row.start.toISOString().replace(".000Z", "Z"), end: row.end.toISOString().replace(".000Z", "Z"),
      }));
    },
    async previous(key: string, interval: Interval): Promise<Previous | undefined> {
      const { rows } = await pool.query<Previous>(
        `SELECT state, starts_at=$2 AND ends_at=$3 AS exact, project_id AS "projectId", client_id AS "clientId",
                confirmed_entry_id AS "entryId", confirmed_project_version AS version
         FROM public.candidate_registrations WHERE scope_key=$1 AND starts_at<$3 AND ends_at>$2
         ORDER BY (state='pending') DESC, starts_at LIMIT 1`, [key, interval.start, interval.end]);
      return rows[0];
    },
    /** Drop this caller's own pending reservation after a definite refusal. */
    async release(key: string, interval: Interval) {
      const { rowCount } = await pool.query(
        `DELETE FROM public.candidate_registrations WHERE scope_key=$1 AND starts_at=$2 AND ends_at=$3 AND state='pending'`,
        [key, interval.start, interval.end]);
      return rowCount === 1;
    },
    /** `unchanged` reads what the owner reviewed once more, after every wait and before the reservation. */
    reserve(key: string, scope: ProjectScope, interval: Interval, project: ReviewedProject, check: () => void,
      unchanged: (db: PoolClient) => Promise<boolean>) {
      return withReviewedProject(key, scope, project, check, async db => {
        if (!await unchanged(db)) return false;
        const result = await db.query(
          `INSERT INTO public.candidate_registrations (scope_key,starts_at,ends_at,project_id,client_id)
           SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (
             SELECT 1 FROM public.candidate_registrations WHERE scope_key=$1 AND starts_at<$3 AND ends_at>$2)`,
          [key, interval.start, interval.end, project.id, project.clientId]);
        return result.rowCount === 1;
      });
    },
    confirm(key: string, scope: ProjectScope, interval: Interval, project: ReviewedProject, entryId: string, check: () => void) {
      return withReviewedProject(key, scope, project, check, async db => {
        const result = await db.query(`UPDATE public.candidate_registrations
          SET state='confirmed', confirmed_entry_id=$6, confirmed_project_version=$7
          WHERE scope_key=$1 AND starts_at=$2 AND ends_at=$3 AND project_id=$4 AND client_id=$5 AND state='pending'`,
          [key, interval.start, interval.end, project.id, project.clientId, entryId, project.version]);
        return result.rowCount === 1;
      });
    },
  };
}
