import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ExtensionSurface } from "@project-management/extension-api";
import { lockCandidates, scopeKey, type OwnerScope } from "../sync/scope.ts";

export interface ExtensionHistory {
  id: string;
  extensionId: string;
  month: string;
  surface: ExtensionSurface;
  state: "queued" | "running" | "completed" | "denied" | "failed";
}

interface Setting { enabled: boolean; version: number }
interface Target { scope: string; clientId: string; extensionId: string }
interface Invocation { month: string; surface: ExtensionSurface; version?: number }
export type ExtensionOperation = Invocation | { jobId: string };
type Prepare = (month: string, surface: ExtensionSurface) => ((check: () => void) => Promise<string>) | null;

const key = "scope = $1 AND client_id = $2 AND extension_id = $3";

export function extensionStore(pool: Pool) {
  async function transaction<T>(begin: string, work: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query(begin);
      const result = await work(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }
  function locked<T>(target: Target,
    operation: (db: PoolClient, args: string[], setting: Setting) => Promise<T>, owner?: OwnerScope) {
    const args = [target.scope, target.clientId, target.extensionId];
    return transaction("BEGIN", async db => {
      // A permission changes only between decisions that depend on it.
      if (owner) await lockCandidates(db, scopeKey(owner));
      await db.query(`INSERT INTO public.client_extensions (scope,client_id,extension_id)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, args);
      const { rows } = await db.query<Setting>(
        `SELECT enabled,version FROM public.client_extensions WHERE ${key} FOR UPDATE`, args);
      return operation(db, args, rows[0]);
    });
  }
  // Commit the claim before invoking trusted code. Losing the response must never reopen a reservation.
  async function claimJob(target: Target, jobId: string, check: () => void) {
    const args = [target.scope, target.clientId, target.extensionId, jobId];
    return transaction("BEGIN", async db => {
      const { rows: [job] } = await db.query<Pick<ExtensionHistory, "id" | "month" | "surface" | "state"> & { version: number }>(
        `SELECT id,month,surface,state,version FROM public.extension_history
         WHERE ${key} AND id=$4 AND surface='job' FOR UPDATE`, args);
      check();
      if (!job) return { status: 404 as const };
      if (job.state !== "queued") return { status: 409 as const };
      await db.query(`UPDATE public.extension_history SET state='running' WHERE ${key} AND id=$4`, args);
      check();
      return { entry: job };
    });
  }

  return {
    list(scope: string, clientId: string) {
      return transaction("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async db => {
        const args = [scope, clientId];
        const settings = await db.query<Setting & { id: string }>(
          "SELECT extension_id AS id,enabled,version FROM public.client_extensions WHERE scope=$1 AND client_id=$2", args);
        const history = await db.query<ExtensionHistory>(
          `SELECT id,extension_id AS "extensionId",month,surface,state FROM public.extension_history
           WHERE scope=$1 AND client_id=$2 ORDER BY created_at DESC,id DESC LIMIT 50`, args);
        return { settings: new Map(settings.rows.map(row => [row.id, row])), history: history.rows };
      });
    },
    update(target: Target, enabled: boolean, version: number, check: () => void, owner: OwnerScope) {
      return locked(target, async (db, args, current) => {
        check();
        if (version !== current.version) return false;
        if (enabled !== current.enabled) await db.query(
          `UPDATE public.client_extensions SET enabled=$4,version=version+1 WHERE ${key}`, [...args, enabled]);
        check();
        return true;
      }, owner);
    },
    async run(target: Target, operation: ExtensionOperation, check: () => void, prepare: Prepare) {
      const starting = "jobId" in operation;
      const reservation = starting ? await claimJob(target, operation.jobId, check)
        : { entry: { ...operation, id: randomUUID() } };
      if (!reservation.entry) return { status: reservation.status };
      const entry = reservation.entry;
      return locked(target, async (db, args, current) => {
        if (!starting) {
          check();
          if (entry.version !== undefined && entry.version !== current.version) return { status: 409 as const };
        }
        const version = entry.version ?? current.version;
        let state: ExtensionHistory["state"] = "denied";
        let text: string | null = null;
        if (current.enabled && version === current.version) {
          let revoked = false;
          function authorize() {
            try { check(); } catch (error) { revoked = true; throw error; }
          }
          try {
            authorize();
            const invoke = prepare(entry.month, entry.surface);
            if (invoke) {
              if (!starting && entry.surface === "job") state = "queued";
              else {
                text = await invoke(authorize);
                state = "completed";
              }
            }
          } catch {
            state = revoked ? "denied" : "failed";
          }
        }
        if (starting) {
          await db.query(`UPDATE public.extension_history SET state=$5 WHERE ${key} AND id=$4`,
            [...args, entry.id, state]);
        } else {
          await db.query(`INSERT INTO public.extension_history
            (scope,client_id,extension_id,id,month,surface,state,version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [...args, entry.id, entry.month, entry.surface, state, version]);
          if (state === "queued") check();
        }
        if (state === "denied") return { status: 403 as const };
        if (state === "failed") return { status: 503 as const };
        return { status: 200 as const, body: { id: entry.id, text } };
      });
    },
  };
}
