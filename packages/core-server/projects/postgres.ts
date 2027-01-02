import { Kysely, PostgresDialect, sql, type ColumnType } from "kysely";
import type { Pool, PoolClient } from "pg";
import { scopeKey } from "../sync/scope.ts";
import { checkChange, ProjectError, validScope, type ProjectScope, type ProjectStore } from "./history.ts";

interface HistoryRow {
  connection_id: string;
  organization_id: string;
  member_id: string;
  user_id: string;
  project_id: string;
  version: ColumnType<string, number, number>;
  changes: ColumnType<Record<string, string | null>, string, string>;
}

function key(scope: ProjectScope) {
  if (!validScope(scope)) throw new ProjectError("invalidInput");
  return { connection_id: scope.connectionId, organization_id: scope.organizationId,
    member_id: scope.memberId, user_id: scope.userId };
}

/** A report worker can read the same scoped history on the connection already holding its job lock. */
export async function listProjectHistories(reader: Pool | PoolClient, scope: ProjectScope) {
  const { connection_id, organization_id, member_id, user_id } = key(scope);
  const { rows } = await reader.query<{ projectId: string; version: string; changes: Record<string, string | null> }>(
    `SELECT project_id AS "projectId", version, changes FROM public.project_history
     WHERE connection_id=$1 AND organization_id=$2 AND member_id=$3 AND user_id=$4`,
    [connection_id, organization_id, member_id, user_id]);
  return rows.map(row => ({ ...row, version: Number(row.version) }));
}

/** With the signed-in owner, a change waits for everything that is being decided from the present memberships. */
export function createProjectHistoryStore(pool: Pool, owner?: { issuer: string; subject: string }): ProjectStore & { close(): Promise<void> } {
  const db = new Kysely<{ project_history: HistoryRow }>({ dialect: new PostgresDialect({ pool }) }).withSchema("public");
  return {
    list: scope => listProjectHistories(pool, scope),
    async confirm(scope, change, checkAccess) {
      checkChange(scope, change);
      const { from, clientId, version } = change;
      const projectKey = { ...key(scope), project_id: change.projectId };
      const point = JSON.stringify({ [from]: clientId });
      await db.transaction().execute(async transaction => {
        // Reports and registrations that checked the membership are saved before it changes.
        if (owner) await sql`SELECT pg_advisory_xact_lock(hashtextextended(${scopeKey({ ...scope, ...owner })}, 0))`.execute(transaction);
        checkAccess?.();
        const write = version === 0
          ? transaction.insertInto("project_history").values({ ...projectKey, version: 1, changes: point })
            .onConflict(conflict => conflict.doNothing()).returning("version")
          : transaction.updateTable("project_history").set({ version: version + 1, changes: sql`changes || ${point}::jsonb` })
            .where(eb => eb.and(projectKey)).where("version", "=", String(version)).returning("version");
        if (!await write.executeTakeFirst()) throw new ProjectError("versionConflict");
        checkAccess?.();
      });
    },
    close: () => db.destroy(),
  };
}
