import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { HTTPException } from "hono/http-exception";

export type AllowedClient = { clientId: string; alias: string };
export type Connection = { id: string; name: string; clients: AllowedClient[] };
export type Change = { enabled: boolean } | { revoke: string } |
  { id?: string; name: string; clients: AllowedClient[] };
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const tag = (scope: string, stamp: string, version: string) => '"' + digest(JSON.stringify([scope, stamp, version])) + '"';

export function permissions(pool: Pool) {
  return {
    async directory(scope: string) {
      const { rows: [row] } = await pool.query<{ enabled: boolean; version: string; connections: Connection[] }>(
        `SELECT enabled,version,COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'name',name,'clients',clients)
          ORDER BY name,id) FROM public.mcp_connections WHERE scope=s.scope),'[]') AS connections
          FROM public.mcp_settings s WHERE scope=$1`, [scope]);
      return row ?? { enabled: false, version: "0", connections: [] };
    },
    async lookup(token: string) {
      const { rows: [row] } = await pool.query<{ scope: string; version: string; clients: AllowedClient[] }>(
        `SELECT scope,version,clients FROM public.mcp_connections JOIN public.mcp_settings USING(scope)
         WHERE token_hash=$1 AND enabled`, [digest(token)]);
      return row;
    },
    async change(scope: string, stamp: string, expected: string, input: Change, check: () => void) {
      const db = await pool.connect();
      let token: string | undefined;
      try {
        await db.query("BEGIN");
        await db.query("INSERT INTO public.mcp_settings(scope) VALUES($1) ON CONFLICT DO NOTHING", [scope]);
        const { rows: [row] } = await db.query<{ version: string; enabled: boolean }>(
          "SELECT version,enabled FROM public.mcp_settings WHERE scope=$1 FOR UPDATE", [scope]);
        if (tag(scope, stamp, row.version) !== expected) throw new HTTPException(409);
        if ("enabled" in input) {
          if (!input.enabled) await db.query("DELETE FROM public.mcp_connections WHERE scope=$1", [scope]);
          await db.query("UPDATE public.mcp_settings SET enabled=$2 WHERE scope=$1", [scope, input.enabled]);
        } else if ("revoke" in input) {
          const result = await db.query("DELETE FROM public.mcp_connections WHERE scope=$1 AND id=$2", [scope, input.revoke]);
          if (!result.rowCount) throw new HTTPException(409);
        } else {
          if (!row.enabled) throw new HTTPException(409);
          if (input.id) {
            const result = await db.query("UPDATE public.mcp_connections SET name=$3,clients=$4 WHERE scope=$1 AND id=$2",
              [scope, input.id, input.name, JSON.stringify(input.clients)]);
            if (!result.rowCount) throw new HTTPException(409);
          } else {
            token = randomBytes(32).toString("base64url");
            await db.query("INSERT INTO public.mcp_connections(scope,id,name,clients,token_hash) VALUES($1,$2,$3,$4,$5)",
              [scope, randomUUID(), input.name, JSON.stringify(input.clients), digest(token)]);
          }
        }
        await db.query("UPDATE public.mcp_settings SET version=version+1 WHERE scope=$1", [scope]);
        check();
        await db.query("COMMIT");
        return { token, version: (BigInt(row.version) + 1n).toString() };
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      } finally {
        db.release();
      }
    },
  };
}
