import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { hasMaterials } from "../reports/material-store.ts";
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
  /** Texts for reports that are kept of this workspace, or null. */
  materials: { count: number; firstAt: string; latestAt: string } | null;
}

const owned = `(${scopeColumns}) = ($1, $2, $3, $4, $5, $6)`;

/** The owner's saved choices. A workspace without one has no project and is not excluded. */
export async function readWorkspaceAssignments(db: Pool | PoolClient, scope: OwnerScope): Promise<Map<string, WorkspaceAssignment>> {
  const { rows } = await db.query<{ workspace: string; project_id: string | null; excluded: boolean; version: string }>(
    `SELECT workspace, project_id, excluded, version FROM public.workspace_assignments WHERE ${owned}`, scopeValues(scope));
  return new Map(rows.map(({ workspace, project_id: projectId, excluded, version }) =>
    [workspace, { workspace, projectId, excluded, version: Number(version) }]));
}

/**
 * Workspaces sent by devices which are not revoked, those with report materials, and those the owner has decided about.
 * The times cover both records. Candidates are calculated from the recorded time alone and do not read this.
 */
export async function listWorkspaces(pool: Pool, scope: OwnerScope): Promise<Workspace[]> {
  const stored = await hasMaterials(pool);
  const wire = (time: string) => `to_char(${time}(at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') COLLATE "C"`;
  const materials = stored ? `SELECT workspace, ${wire("min")} AS first, ${wire("max")} AS latest, count(*)::int AS count
      FROM public.report_materials WHERE scope = $7 AND text IS NOT NULL GROUP BY workspace`
    : "SELECT NULL AS workspace, NULL AS first, NULL AS latest, NULL::int AS count WHERE false";
  const { rows } = await pool.query<{ workspace: string; first: string | null; latest: string | null;
    project_id: string | null; excluded: boolean | null; version: string | null;
    material_count: number | null; material_first: string; material_latest: string }>(`
    WITH kept AS (${materials})
    SELECT workspace, seen.first, seen.latest, assigned.project_id, assigned.excluded, assigned.version,
      kept.count AS material_count, kept.first AS material_first, kept.latest AS material_latest
    FROM (
      SELECT workspace, min(first) AS first, max(latest) AS latest FROM (
        SELECT w.workspace, w.first_capture AS first, w.latest_capture AS latest
        FROM public.device_workspaces w JOIN public.sync_devices d USING (device_id)
        WHERE ${owned} AND d.revoked_at IS NULL
        UNION ALL SELECT workspace, first, latest FROM kept
      ) record GROUP BY workspace
    ) seen FULL JOIN (SELECT * FROM public.workspace_assignments WHERE ${owned}) assigned USING (workspace)
    LEFT JOIN kept USING (workspace)
    ORDER BY workspace`, [...scopeValues(scope), ...(stored ? [extensionScopeKey(scope)] : [])]);
  return rows.map(row => ({ workspace: row.workspace, firstCapture: row.first, latestCapture: row.latest,
    projectId: row.project_id, excluded: row.excluded ?? false, version: Number(row.version ?? 0),
    materials: row.material_count === null ? null : { count: row.material_count, firstAt: row.material_first, latestAt: row.material_latest } }));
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
