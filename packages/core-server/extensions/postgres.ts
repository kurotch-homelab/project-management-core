import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ExtensionSurface } from "@project-management/extension-api";

export interface ExtensionHistory {
  id: string;
  extensionId: string;
  month: string;
  surface: ExtensionSurface;
  state: "queued" | "completed" | "denied" | "failed";
}

interface Setting { enabled: boolean; version: number }
interface Target { scope: string; clientId: string; extensionId: string }
export type ExtensionOperation = { month: string; surface: ExtensionSurface } | { jobId: string };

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
  function locked<T>(target: Target, check: () => void,
    operation: (db: PoolClient, args: string[], setting: Setting) => Promise<T>) {
    const args = [target.scope, target.clientId, target.extensionId];
    return transaction("BEGIN", async db => {
      await db.query(`INSERT INTO public.client_extensions (scope,client_id,extension_id)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, args);
      const { rows } = await db.query<Setting>(
        `SELECT enabled,version FROM public.client_extensions WHERE ${key} FOR UPDATE`, args);
      check();
      const result = await operation(db, args, rows[0]);
      check();
      return result;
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
    update(target: Target, enabled: boolean, version: number, check: () => void) {
      return locked(target, check, async (db, args, current) => {
        if (version !== current.version) return false;
        if (enabled !== current.enabled) await db.query(
          `UPDATE public.client_extensions SET enabled=$4,version=version+1 WHERE ${key}`, [...args, enabled]);
        return true;
      });
    },
    run(target: Target, operation: ExtensionOperation, check: () => void,
      permits: (month: string, surface: ExtensionSurface) => boolean,
      invoke: (month: string, surface: ExtensionSurface) => Promise<string>) {
      return locked(target, check, async (db, args, current) => {
        let entry: Pick<ExtensionHistory, "id" | "month" | "surface" | "state">;
        let version = current.version;
        const starting = "jobId" in operation;
        if (starting) {
          const result = await db.query<typeof entry & { version: number }>(
            `SELECT id,month,surface,state,version FROM public.extension_history
             WHERE ${key} AND id=$4 AND surface='job'`, [...args, operation.jobId]);
          if (!result.rows.length) return { status: 404 as const };
          if (result.rows[0].state !== "queued") return { status: 409 as const };
          entry = result.rows[0];
          version = result.rows[0].version;
        } else {
          entry = { ...operation, id: randomUUID(), state: "queued" };
        }
        check();
        let text: string | null = null;
        if (!current.enabled || version !== current.version || !permits(entry.month, entry.surface)) {
          entry.state = "denied";
        } else if (entry.surface !== "job" || starting) {
          try {
            text = await invoke(entry.month, entry.surface);
            entry.state = "completed";
          } catch {
            entry.state = "failed";
          }
        }
        if (starting) {
          await db.query(`UPDATE public.extension_history SET state=$5 WHERE ${key} AND id=$4`,
            [...args, entry.id, entry.state]);
        } else {
          await db.query(`INSERT INTO public.extension_history
            (scope,client_id,extension_id,id,month,surface,state,version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [...args, entry.id, entry.month, entry.surface, entry.state, version]);
        }
        if (entry.state === "denied") return { status: 403 as const };
        if (entry.state === "failed") return { status: 503 as const };
        return { status: 200 as const, body: { id: entry.id, text } };
      });
    },
  };
}
