import type { Pool, PoolClient } from "pg";
import { readReview, updateReview, type ReportChange } from "./review.ts";
import { HTTPException } from "hono/http-exception";

export interface ReportTarget { scope: string; clientId: string; extensionId: string; period: string }
export interface Original { version: number; included: number; excluded: number; body: string }
export interface ReportJob {
  id: string;
  state: "pending" | "completed" | "denied" | "failed";
  original: Original | null;
}
type Generated = Omit<Original, "version">;
const settingKey = "scope=$1 AND client_id=$2 AND extension_id=$3";
const periodKey = settingKey + " AND period=$4";
const jobKey = periodKey + " AND id=$5";
const params = (t: ReportTarget) => [t.scope, t.clientId, t.extensionId, t.period];

export function reportStore(pool: Pool) {
  async function transaction<T>(work: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const value = await work(db);
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally { db.release(); }
  }

  async function setting(db: PoolClient, target: ReportTarget) {
    const { rows } = await db.query<{ enabled: boolean; version: number }>(
      "SELECT enabled,version FROM public.client_extensions WHERE " + settingKey + " FOR SHARE", params(target).slice(0, 3));
    if (!rows[0]?.enabled) throw new HTTPException(403);
    return rows[0].version;
  }

  function lockPeriod(db: PoolClient, target: ReportTarget) {
    return db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(params(target))]);
  }

  return {
    review(target: ReportTarget, id: string, version: number, check: () => Promise<void>, operation?: ReportChange | { action: "export"; revision: number }) {
      return transaction(async db => {
        if (await setting(db, target) !== version) throw new HTTPException(409);
        await lockPeriod(db, target);
        const period = params(target);
        const review = await readReview(db, period, id, !operation);
        if (operation?.action === "export") {
          const latest = review.revisions[0];
          if (!review.current || !latest.approvedAt || latest.revision !== operation.revision) throw new HTTPException(409);
        } else if (operation) {
          await updateReview(db, period, review, operation);
        }
        // Re-resolve the active owner and catalog after any wait for the setting or report lock.
        await check();
        return review;
      });
    },

    reserve(target: ReportTarget, id: string, version: number, authorize: () => void) {
      return transaction(async db => {
        if (await setting(db, target) !== version) throw new HTTPException(409);
        authorize();
        const args = [...params(target), id];
        // A replay can collide with both the request key and the period-qualified key.
        await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [...args, version]);
        const { rowCount } = await db.query("SELECT 1 FROM public.report_jobs WHERE " + jobKey + " AND setting_version=$6", [...args, version]);
        if (!rowCount) throw new HTTPException(409);
        authorize();
      });
    },

    list(target: ReportTarget, id: string | undefined, authorize: () => void, version?: number) {
      return transaction(async db => {
        const current = await setting(db, target);
        if (version !== undefined && version !== current) throw new HTTPException(409);
        const args = params(target);
        if (id) args.push(id);
        const { rows } = await db.query<ReportJob>(`SELECT j.id,j.state,
          CASE WHEN o.job_id IS NOT NULL THEN json_build_object('version',o.version,'included',o.included,
            'excluded',o.excluded,'body',o.body) END AS original
          FROM (SELECT * FROM public.report_jobs WHERE ${id ? jobKey : periodKey}
            ORDER BY created_at DESC,id DESC LIMIT 50) j
          LEFT JOIN public.report_originals o ON (o.scope,o.client_id,o.extension_id,o.period,o.job_id)
            = (j.scope,j.client_id,j.extension_id,j.period,j.id)
          ORDER BY j.created_at DESC,j.id DESC`, args);
        authorize();
        return rows;
      });
    },

    execute(target: ReportTarget, id: string, generate: (reader: PoolClient) => Promise<Generated>) {
      return transaction(async db => {
        const args = [...params(target), id];
        const { rows: [job] } = await db.query<{ setting_version: number }>(
          `SELECT setting_version FROM public.report_jobs WHERE ${jobKey} AND state='pending' FOR UPDATE SKIP LOCKED`, args);
        if (!job) return;
        let state: ReportJob["state"];
        let output: Generated | undefined;
        await db.query("SAVEPOINT report_input");
        try {
          if (await setting(db, target) !== job.setting_version) throw new HTTPException(403);
          output = await generate(db);
          state = "completed";
        } catch (error) {
          await db.query("ROLLBACK TO SAVEPOINT report_input");
          state = error instanceof HTTPException && [401,403,404,409].includes(error.status) ? "denied" : "failed";
        }
        if (output) {
          // Serialize version allocation for this exact report. A hash collision only makes another writer wait.
          await lockPeriod(db, target);
          await db.query(`INSERT INTO public.report_originals (scope,client_id,extension_id,period,job_id,version,included,excluded,body)
            SELECT $1,$2,$3,$4,$5,COALESCE(MAX(version),0)+1,$6,$7,$8 FROM public.report_originals WHERE ${periodKey}`,
            [...args, output.included, output.excluded, output.body]);
        }
        await db.query("UPDATE public.report_jobs SET state=$6 WHERE " + jobKey, [...args, state]);
      });
    },
  };
}
