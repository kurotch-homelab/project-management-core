import type { Pool, PoolClient } from "pg";
import { lockCandidates, scopeColumns, scopeKey, scopeValues, type OwnerScope } from "./scope.ts";
import { transaction } from "./transaction.ts";

export interface WorkspaceAssignment {
  workspace: string;
  projectId: string | null;
  /** Not counted as work. It takes precedence over the project. */
  excluded: boolean;
  /** 0 until the owner decides something. */
  version: number;
}

export interface Workspace extends WorkspaceAssignment {
  firstCapture: string | null;
  latestCapture: string | null;
}

const owned = `(${scopeColumns}) = ($1, $2, $3, $4, $5, $6)`;

/** The owner's saved choices. A workspace without one has no project and is not excluded. */
export async function readWorkspaceAssignments(db: Pool | PoolClient, scope: OwnerScope): Promise<Map<string, WorkspaceAssignment>> {
  const { rows } = await db.query<{ workspace: string; project_id: string | null; excluded: boolean; version: string }>(
    `SELECT workspace, project_id, excluded, version FROM public.workspace_assignments WHERE ${owned}`, scopeValues(scope));
  return new Map(rows.map(({ workspace, project_id: projectId, excluded, version }) =>
    [workspace, { workspace, projectId, excluded, version: Number(version) }]));
}

/** Workspaces sent by devices which are not revoked, and those the owner has decided about. */
export async function listWorkspaces(pool: Pool, scope: OwnerScope): Promise<Workspace[]> {
  const { rows } = await pool.query<{ workspace: string; first: string | null; latest: string | null;
    project_id: string | null; excluded: boolean | null; version: string | null }>(`
    SELECT workspace, seen.first, seen.latest, assigned.project_id, assigned.excluded, assigned.version
    FROM (
      SELECT w.workspace, min(w.first_capture) AS first, max(w.latest_capture) AS latest
      FROM public.device_workspaces w JOIN public.sync_devices d USING (device_id)
      WHERE ${owned} AND d.revoked_at IS NULL GROUP BY w.workspace
    ) seen FULL JOIN (SELECT * FROM public.workspace_assignments WHERE ${owned}) assigned USING (workspace)
    ORDER BY workspace`, scopeValues(scope));
  return rows.map(row => ({ workspace: row.workspace, firstCapture: row.first, latestCapture: row.latest,
    projectId: row.project_id, excluded: row.excluded ?? false, version: Number(row.version ?? 0) }));
}

/** Saves a choice made on the given version. Undefined when it has changed since. */
export async function saveWorkspaceAssignment(pool: Pool, scope: OwnerScope, input: WorkspaceAssignment): Promise<WorkspaceAssignment | undefined> {
  const values = [...scopeValues(scope), input.workspace, input.projectId, input.excluded];
  return transaction(pool, async db => {
    // A registration which has checked the candidate is reserved before the choice changes.
    await lockCandidates(db, scopeKey(scope));
    const { rowCount } = input.version === 0
      ? await db.query(`INSERT INTO public.workspace_assignments (${scopeColumns}, workspace, project_id, excluded, version)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1) ON CONFLICT DO NOTHING`, values)
      : await db.query(`UPDATE public.workspace_assignments SET project_id = $8, excluded = $9, version = version + 1
        WHERE ${owned} AND workspace = $7 AND version = $10`, [...values, input.version]);
    return rowCount ? { ...input, version: input.version + 1 } : undefined;
  });
}
