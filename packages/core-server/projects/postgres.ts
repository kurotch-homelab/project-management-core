import { Kysely, PostgresDialect, sql, type ColumnType } from "kysely";
import type { Pool } from "pg";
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

export function createProjectHistoryStore(pool: Pool): ProjectStore & { close(): Promise<void> } {
  const db = new Kysely<{ project_history: HistoryRow }>({ dialect: new PostgresDialect({ pool }) }).withSchema("public");
  return {
    async list(scope) {
      const rows = await db.selectFrom("project_history").select(["project_id", "version", "changes"])
        .where(eb => eb.and(key(scope))).execute();
      return rows.map(row => ({ projectId: row.project_id, version: Number(row.version), changes: row.changes }));
    },
    async confirm(scope, change, checkAccess) {
      checkChange(scope, change);
      const { from, clientId, version } = change;
      const projectKey = { ...key(scope), project_id: change.projectId };
      const point = JSON.stringify({ [from]: clientId });
      await db.transaction().execute(async transaction => {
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
