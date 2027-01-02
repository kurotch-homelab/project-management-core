import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { timeline, type SavedHistory } from "../projects/history.ts";
import { clientOnDate, indexMemberships } from "../projects/membership.ts";
import { listProjectHistories } from "../projects/postgres.ts";
import { lockCandidates, scopeKey, type OwnerScope } from "../sync/scope.ts";
import { readWorkspaceAssignments } from "../sync/workspaces.ts";
import type { Entries, EntryRef } from "./entries.ts";
import type { Assignment, Memberships } from "./routing.ts";

/*
 * The one place that decides whether what a text was made from belongs to the client. Every use of a text asks here,
 * after all locks are held and before anything is handed on: writing the prompt, handing it out, finishing, saving,
 * reading a daily report again and showing the materials.
 */

/** Material ID, workspace, project and local day. */
export type MaterialRef = [string, string, string, string];

/** Everything a text was made from, without any of the texts. */
export interface Basis {
  format: 3;
  owner: OwnerScope;
  materials: MaterialRef[];
  /** Materials that arrived through a daily report. Their text may have expired since. */
  inherited: MaterialRef[];
  /** Workspace, project and local days of all these materials. */
  places: [string, string, string[]][];
  /** Every time entry that was described or counted, also in the daily reports. */
  records: EntryRef[];
  /** The registered time that was shown: project, local day and seconds. */
  hours: [string, string, number][];
  /** Every project that was named, with the local days. */
  work: [string, string[]][];
  /** The daily reports that were read. */
  reports: { period: string; version: number; revision: number }[];
  /** The granted months that were needed. */
  months: string[];
  /** The versions of the choices that led here. */
  assignments: Record<string, number>;
  projects: Record<string, number>;
  setting: number;
}

/** The registered time a later revision was checked against. It takes the place of the time in the basis. */
export interface RevisionTime { records: EntryRef[]; hours: [string, string, number][] }

/** What a revision rests on. What was described in the original stays, because its words may still be there. */
export function basisOf(basis: unknown, time: RevisionTime | null) {
  return time && recorded(basis) ? { ...basis, hours: time.hours, records: [...basis.records.filter(([key]) => !key.startsWith("w:")), ...time.records] } : basis;
}

/** Collects days under a key. */
export class DaySets {
  readonly #days = new Map<string, Set<string>>();
  add(key: readonly string[], days: Iterable<string>) {
    const name = JSON.stringify(key);
    const known = this.#days.get(name) ?? new Set<string>();
    this.#days.set(name, known);
    for (const day of days) known.add(day);
  }
  entries(): [string[], string[]][] { return [...this.#days].map(([name, days]) => [JSON.parse(name) as string[], [...days].sort()]); }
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

export const recorded = (basis: unknown): basis is Basis => !!basis && typeof basis === "object" && "format" in basis && basis.format === 3;

/** The project that makes material of this workspace and day the client's now, or null if it is not. */
export function materialProject(workspace: string, day: string, clientId: string, { assignments, memberships }: Routing) {
  const now = assignments.get(workspace);
  return now && !now.excluded && now.projectId && clientOnDate(memberships.get(now.projectId), day) === clientId ? now.projectId : null;
}

const owns = (projectId: string, days: readonly string[], clientId: string, { memberships }: Routing) =>
  days.every(day => clientOnDate(memberships.get(projectId), day) === clientId);

/**
 * Whether the owner's choices still give all of it to the client, each material under the project it was shown with.
 * Without a record of the sources nobody can tell, so the answer is no.
 */
export function routed(basis: unknown, clientId: string, routing: Routing, months: readonly string[]): basis is Basis {
  return recorded(basis) && basis.months.every(month => months.includes(month)) &&
    basis.places.every(([workspace, projectId, days]) => days.every(day => materialProject(workspace, day, clientId, routing) === projectId)) &&
    basis.work.every(([projectId, days]) => owns(projectId, days, clientId, routing));
}

/** Whether every time entry is still as it was used, where it is kept. One that was moved, redated or deleted counts as gone. */
export function recordsStand(basis: Basis, entries: Entries) {
  return basis.records.every(([key, projectId, days]) => {
    const now = entries.get(key);
    return now?.projectId === projectId && now.days.length === days.length && now.days.every((day, index) => day === days[index]);
  });
}

/** Both at once. */
export function holds(basis: unknown, clientId: string, routing: Routing, months: readonly string[], entries: Entries): basis is Basis {
  return routed(basis, clientId, routing, months) && recordsStand(basis, entries);
}

/** How a saved draft relates to its sources today. */
export interface DraftStanding {
  /** Assignments, memberships and exclusions. Unknown for drafts from before this was recorded. */
  routing: BasisState;
  /** Time entries and the registered time. Unavailable if they cannot be read now. */
  time: BasisState | "unavailable";
  /** Materials the owner has deleted since. */
  deleted: number;
  /** The registered time now, to hand back with a revision that was brought in line with it. */
  registered?: CheckedTime;
}

/** Time per project and day without the days that have none, and the IDs of all time entries it was counted from. */
export interface CheckedTime { hours: { projectId: string; date: string; seconds: number }[]; entries: string[] }
export const checkedTime = ({ records, hours }: RevisionTime): CheckedTime =>
  ({ hours: hours.map(([projectId, date, seconds]) => ({ projectId, date, seconds })), entries: records.map(([key]) => key.slice(2)).sort() });
/** Whatever the order. */
export function sameTime(given: CheckedTime, now: CheckedTime) {
  const text = ({ hours, entries }: CheckedTime) => JSON.stringify([hours.map(row => JSON.stringify([row.projectId, row.date, row.seconds])).sort(), [...entries].sort()]);
  return text(given) === text(now);
}

/** The materials of these drafts whose text the owner deleted. Expired ones are gone altogether and not among them. */
export async function deletedMaterials(db: Pool | PoolClient, scope: string, refs: readonly MaterialRef[]) {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM public.report_materials WHERE scope=$1 AND id=ANY($2) AND text IS NULL", [scope, [...new Set(refs.map(([id]) => id))]]);
  return new Set(rows.map(row => row.id));
}

/** For a saved draft, with everything read anew. `hours` counts the present time the same way as when it was written. */
export async function draftStanding(db: PoolClient, scope: string, clientId: string, basis: unknown, time: RevisionTime | null, routing: Routing,
  now: { entries: Entries; time(basis: Basis): RevisionTime } | null): Promise<DraftStanding> {
  if (!recorded(basis)) return { routing: "unknown", time: "unknown", deleted: 0 };
  // A checked revision was brought in line with the entries of then. What it had described may be gone since, but not another client's.
  const stands = now && (time ? recordsStand({ ...basis, records: time.records }, now.entries) && basis.records.every(([key]) => {
    const entry = now.entries.get(key);
    return key.startsWith("w:") || !entry || owns(entry.projectId, entry.days, clientId, routing);
  }) : recordsStand(basis, now.entries));
  const same = stands && JSON.stringify(now.time(basis).hours) === JSON.stringify((time ?? basis).hours);
  return { routing: basisState(basis, clientId, routing), time: now ? same ? "current" : "changed" : "unavailable",
    deleted: (await deletedMaterials(db, scope, [...basis.materials, ...basis.inherited])).size, ...(now && { registered: checkedTime(now.time(basis)) }) };
}

export interface Attempt {
  target: { scope: string; clientId: string };
  basis: unknown;
  routing: Routing;
  months: readonly string[];
  entries: Entries;
  /** The device that writes or wrote it, with its run once there is one. */
  device?: { id: string; run?: string };
}

/**
 * Everything at once, for a text on its way. Ask with all locks held and after the time entries were read under them:
 * the choices of the owner, the granted months, the entries, the texts that were shown, the device and its lease.
 */
export async function stillHolds(db: PoolClient, { target, basis, routing, months, entries, device }: Attempt) {
  if (!holds(basis, target.clientId, routing, months, entries) || extensionScopeKey(basis.owner) !== target.scope) return false;
  const ids = [...new Set(basis.materials.map(([id]) => id))];
  const { rows: [{ count }] } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.report_materials WHERE scope=$1 AND id=ANY($2) AND text IS NOT NULL", [target.scope, ids]);
  if (count !== ids.length) return false;
  if (!device) return true;
  const { rowCount } = await db.query(`SELECT 1 FROM public.sync_devices d WHERE d.device_id=$1 AND d.revoked_at IS NULL
    AND (d.expires_at IS NULL OR d.expires_at > public.report_clock())
    AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM public.report_runs r WHERE r.id=$2 AND r.device_id=d.device_id
      AND r.state='received'))`, [device.id, device.run ?? null]);
  return rowCount === 1;
}

export type BasisState = "current" | "changed" | "unknown";

/** For a saved draft. It depends on the choices of the owner alone, so materials that expired or were deleted change nothing. */
export function basisState(basis: unknown, clientId: string, routing: Routing): BasisState {
  if (!recorded(basis)) return "unknown";
  return basis.places.every(([workspace, , days]) => days.every(day => materialProject(workspace, day, clientId, routing))) &&
    basis.work.every(([projectId, days]) => owns(projectId, days, clientId, routing)) ? "current" : "changed";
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
    FROM (SELECT basis - 'materials' - 'inherited' - 'records' - 'hours' AS basis FROM public.report_jobs
      WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4 AND id=$5) job`, [...period, jobId]);
  if (!job) throw new HTTPException(404);
  if (recorded(job.basis) && extensionScopeKey(job.basis.owner) !== scope) throw new Error("Report basis of another owner");
  return basisState(job.basis, clientId, routingOf(job.assignments, job.histories));
}

/** Identifies what a reader of several pages saw: the owner's choices, and how many of the texts are left. */
export function shownVersion({ assignments, projectVersions }: Routing, texts: number) {
  return createHash("sha256").update(JSON.stringify([[...assignments].map(([workspace, { version }]) => [workspace, version]).sort(), [...projectVersions].sort(), texts])).digest("hex").slice(0, 32);
}

/**
 * Whether the name of a workspace may be shown to this client. Used materials must still be the client's on one of
 * their days. Unused ones may be undecided as well, but not another client's.
 */
export function nameable(workspace: string, days: readonly string[], used: boolean, clientId: string, routing: Routing) {
  if (used) return days.some(day => materialProject(workspace, day, clientId, routing));
  const projectId = routing.assignments.get(workspace)?.projectId;
  return !projectId || days.some(day => [null, clientId].includes(clientOnDate(routing.memberships.get(projectId), day)));
}
