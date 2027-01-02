import { HTTPException } from "hono/http-exception";
import type { PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { timeline, type SavedHistory } from "../projects/history.ts";
import { clientOnDate, indexMemberships } from "../projects/membership.ts";
import { listProjectHistories } from "../projects/postgres.ts";
import { lockCandidates, scopeKey, type OwnerScope } from "../sync/scope.ts";
import { readWorkspaceAssignments } from "../sync/workspaces.ts";
import type { Assignment, Memberships } from "./routing.ts";

/*
 * The one place that decides whether what a text was made from belongs to the client. Every use of a text asks here,
 * in a transaction that holds the lock of the owner: selecting, handing out, finishing, saving and showing.
 */

/** Workspace, project and the local days on which a text used it, and the same for time without a workspace. */
export interface Routes {
  materials: [string, string, string[]][];
  work: [string, string[]][];
}

export interface UsedReport { period: string; version: number; revision: number; use: "material" | "sample" }
/** Material ID, workspace, project and local day. */
export type MaterialRef = [string, string, string, string];

/** Everything that can have influenced a text, kept without any of the texts. */
export interface Basis {
  format: 2;
  owner: OwnerScope;
  materials: MaterialRef[];
  /** Materials that arrived through a daily report. Their text may have expired since. */
  inherited: MaterialRef[];
  /** ID if the source has one, project and local days of each described time entry. */
  records: [string | null, string, string[]][];
  /** What the text was written from directly, with the registered time that was shown. */
  own: Routes;
  /** What the daily reports in it and the samples of its style were written from. */
  reports: Routes;
  /** What those had learned their style from, and so on. A phrase can travel that way. */
  lineage: Routes;
  used: UsedReport[];
  /** The versions of the choices that led here. */
  assignments: Record<string, number>;
  projects: Record<string, number>;
  setting: number;
  /** The granted months that were needed. */
  months: string[];
}

export class RouteSet {
  readonly #materials = new Map<string, Set<string>>();
  readonly #work = new Map<string, Set<string>>();
  static #add(map: Map<string, Set<string>>, key: string, days: readonly string[]) {
    const known = map.get(key) ?? new Set<string>();
    map.set(key, known);
    for (const day of days) known.add(day);
  }
  material(workspace: string, projectId: string, ...days: string[]) { RouteSet.#add(this.#materials, JSON.stringify([workspace, projectId]), days); }
  work(projectId: string, ...days: string[]) { RouteSet.#add(this.#work, projectId, days); }
  merge(...sets: Routes[]) {
    for (const set of sets) {
      for (const [workspace, projectId, days] of set.materials) this.material(workspace, projectId, ...days);
      for (const [projectId, days] of set.work) this.work(projectId, ...days);
    }
  }
  routes(): Routes {
    return { materials: [...this.#materials].map(([key, days]) => [...JSON.parse(key) as [string, string], [...days].sort()]),
      work: [...this.#work].map(([projectId, days]) => [projectId, [...days].sort()]) };
  }
}

/** The owner's choices as they are now. */
export interface Routing {
  assignments: ReadonlyMap<string, Assignment & { version: number }>;
  memberships: Memberships;
  projectVersions: ReadonlyMap<string, number>;
}

/**
 * Keeps out every change of an assignment, a membership, an exclusion, a permission or a device until the transaction
 * ends. Take it before the rows of settings, jobs and devices. Read only after it, with statements that see the latest commit.
 */
export const lockOwner = (db: PoolClient, owner: OwnerScope) => lockCandidates(db, scopeKey(owner));

function routingOf(assignments: readonly { workspace: string; projectId: string | null; excluded: boolean; version: number }[], histories: readonly SavedHistory[]): Routing {
  const memberships = histories.flatMap(({ projectId, changes }) => timeline(changes).flatMap(period =>
    period.clientId === null ? [] : [{ ...period, id: projectId, clientId: period.clientId }]));
  return { assignments: new Map(assignments.map(row => [row.workspace, row])), memberships: indexMemberships(memberships),
    projectVersions: new Map(histories.map(row => [row.projectId, row.version])) };
}

export async function readRouting(db: PoolClient, owner: OwnerScope, known?: ReadonlySet<string>): Promise<Routing> {
  const assignments = await readWorkspaceAssignments(db, owner);
  const { connectionId, organizationId, memberId, userId } = owner;
  const histories = await listProjectHistories(db, { connectionId, organizationId, memberId, userId });
  return routingOf([...assignments.values()], known ? histories.filter(row => known.has(row.projectId)) : histories);
}

/** From nothing in common with the client to exactly as it was used. */
const Standing = { Moved: 0, Client: 1, Projects: 2, Same: 3 } as const;

/**
 * Same: every workspace still has its project, and the project its client, on each day. Projects: a workspace has
 * another project of the client by now, and the former one is still the client's too. Client: only the present project is.
 */
function standing(routes: Routes, clientId: string, { assignments, memberships }: Routing): number {
  const owned = (projectId: string, days: readonly string[]) => {
    const periods = memberships.get(projectId);
    return days.every(day => clientOnDate(periods, day) === clientId);
  };
  let result: number = Standing.Same;
  for (const [projectId, days] of routes.work) if (!owned(projectId, days)) return Standing.Moved;
  for (const [workspace, projectId, days] of routes.materials) {
    const now = assignments.get(workspace);
    if (!now || now.excluded || !now.projectId || !owned(now.projectId, days)) return Standing.Moved;
    if (now.projectId !== projectId) result = Math.min(result, owned(projectId, days) ? Standing.Projects : Standing.Client);
  }
  return result;
}

const recorded = (basis: unknown): basis is Basis => !!basis && typeof basis === "object" && "format" in basis && basis.format === 2;

/** Whether a saved report may be read for another text. Without a record of its sources nobody can tell. */
export function reusable(basis: unknown, clientId: string, routing: Routing, period: string, months: readonly string[]): basis is Basis {
  return recorded(basis) && months.includes(period.slice(0, 7)) &&
    [basis.own, basis.reports, basis.lineage].every(routes => standing(routes, clientId, routing) >= Standing.Projects);
}

/** Whether a text on its way is still about this client, with its projects as they were given to the writer. */
export async function stillHolds(db: PoolClient, target: { scope: string; clientId: string }, basis: Basis, routing: Routing, months: readonly string[],
  rows?: readonly unknown[]) {
  if (!recorded(basis) || extensionScopeKey(basis.owner) !== target.scope || !basis.months.every(month => months.includes(month)) ||
      standing(basis.own, target.clientId, routing) < Standing.Same ||
      [basis.reports, basis.lineage].some(routes => standing(routes, target.clientId, routing) < Standing.Projects)) return false;
  if (rows) {
    // A time entry can have been given to another project, or be gone, where it is kept.
    const current = new Map(rows.flatMap(row => row && typeof row === "object" && "id" in row ? [[row.id, row as Record<string, unknown>] as const] : []));
    if (!basis.records.every(([id, projectId]) => id === null || current.get(id)?.projectId === projectId)) return false;
  }
  const ids = [...new Set(basis.materials.map(([id]) => id))];
  const { rows: [{ count }] } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.report_materials WHERE scope=$1 AND id=ANY($2) AND text IS NOT NULL", [target.scope, ids]);
  return count === ids.length;
}

export type BasisState = "current" | "changed" | "unknown";

/** For a saved draft. It depends on the choices of the owner alone, so materials that expired or were deleted change nothing. */
export function basisState(basis: unknown, clientId: string, routing: Routing): BasisState {
  if (!recorded(basis)) return "unknown";
  return [basis.own, basis.reports].every(routes => standing(routes, clientId, routing) >= Standing.Client) ? "current" : "changed";
}

/**
 * Whether the sources of a saved draft still belong to its client, for an extension that hands the draft on. One
 * statement reads the draft and the owner's choices from the same snapshot, and nothing is locked. The answer is true
 * for that moment only: ask again right before handing the draft on.
 */
export async function reportBasisState(db: PoolClient, period: readonly string[], jobId: string): Promise<BasisState> {
  const [scope, clientId] = period;
  const ownedBy = (...columns: [string, string][]) => columns.map(([column, name]) => `${column}=job.basis->'owner'->>'${name}'`).join(" AND ");
  const connection: [string, string][] = [["connection_id", "connectionId"], ["organization_id", "organizationId"], ["user_id", "userId"], ["member_id", "memberId"]];
  const { rows: [job] } = await db.query<{ basis: unknown; assignments: Parameters<typeof routingOf>[0]; histories: SavedHistory[] }>(`
    SELECT job.basis,
      coalesce((SELECT jsonb_agg(jsonb_build_object('workspace',workspace,'projectId',project_id,'excluded',excluded,'version',version))
        FROM public.workspace_assignments WHERE ${ownedBy(["owner_issuer", "issuer"], ["owner_subject", "subject"], ...connection)}),'[]') AS assignments,
      coalesce((SELECT jsonb_agg(jsonb_build_object('projectId',project_id,'version',version,'changes',changes))
        FROM public.project_history WHERE ${ownedBy(...connection)}),'[]') AS histories
    FROM (SELECT basis - 'materials' - 'inherited' - 'records' AS basis FROM public.report_jobs
      WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4 AND id=$5) job`, [...period, jobId]);
  if (!job) throw new HTTPException(404);
  if (recorded(job.basis) && extensionScopeKey(job.basis.owner) !== scope) throw new Error("Report basis of another owner");
  return basisState(job.basis, clientId, routingOf(job.assignments, job.histories));
}

/** The project that makes material of this workspace and day the client's, or null if it is not. */
export function materialProject(workspace: string, day: string, clientId: string, routing: Routing) {
  const projectId = routing.assignments.get(workspace)?.projectId;
  return projectId && standing({ materials: [[workspace, projectId, [day]]], work: [] }, clientId, routing) === Standing.Same ? projectId : null;
}

/** Whether a workspace is the client's business: undecided, left out, or assigned to one of its projects. */
export function concerns(workspace: string, clientId: string, { assignments, memberships }: Routing) {
  const projectId = assignments.get(workspace)?.projectId;
  const periods = projectId ? memberships.get(projectId) : undefined;
  return !periods?.length || periods.some(period => period.clientId === clientId);
}
