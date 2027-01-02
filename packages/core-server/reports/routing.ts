import { Temporal } from "@js-temporal/polyfill";
import { clientOnDate, type ProjectMembership } from "../projects/membership.ts";

export interface Assignment { projectId: string | null; excluded: boolean }
export type Memberships = ReadonlyMap<string, readonly ProjectMembership[]>;
export type Assignments = ReadonlyMap<string, Assignment>;

export interface MaterialRow {
  id: string;
  workspace: string;
  at: Date;
  kind: "request" | "reply" | "commit";
  session: string;
}
export interface RoutedMaterial extends MaterialRow { projectId: string; day: string }

/** Why a material was left out. Materials of other clients are not reported here. */
export type UnusedReason = "unassigned" | "excluded" | "unconfirmed";
export interface Unused { workspace: string; reason: UnusedReason; count: number }

/** What a text was made from. It can be checked again without the text. */
export interface Basis {
  /** ID, workspace, project and local day of each material. */
  materials: [string, string, string, string][];
  /** The same for materials that arrived through an earlier report. Their text may have been deleted since. */
  inherited: [string, string, string, string][];
  /** Project and local day of each time entry. */
  entries: [string, string][];
}

export const emptyBasis = (): Basis => ({ materials: [], inherited: [], entries: [] });

export function localDay(at: Date, timeZone: string) {
  return Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(timeZone).toPlainDate().toString();
}

/**
 * Workspace, then project, then the client the project belonged to on that day. Anything undecided stays out,
 * because a text in the report of the wrong client cannot be taken back.
 */
export function routeMaterials<T extends MaterialRow>(rows: readonly T[], clientId: string, timeZone: string,
  assignments: Assignments, memberships: Memberships) {
  const used: (T & { projectId: string; day: string })[] = [];
  const unused = new Map<string, Unused>();
  function skip(workspace: string, reason: UnusedReason) {
    const key = JSON.stringify([workspace, reason]);
    const entry = unused.get(key);
    if (entry) entry.count++;
    else unused.set(key, { workspace, reason, count: 1 });
  }
  for (const row of rows) {
    const assignment = assignments.get(row.workspace);
    if (assignment?.excluded) { skip(row.workspace, "excluded"); continue; }
    if (!assignment?.projectId) { skip(row.workspace, "unassigned"); continue; }
    const day = localDay(row.at, timeZone);
    const client = clientOnDate(memberships.get(assignment.projectId), day);
    if (client === null) skip(row.workspace, "unconfirmed");
    else if (client === clientId) used.push({ ...row, projectId: assignment.projectId, day });
  }
  return { used, unused: [...unused.values()].sort((a, b) => b.count - a.count || a.workspace.localeCompare(b.workspace)) };
}

/** Whether everything in the basis would still be routed to this client. */
export function basisHolds(basis: Basis, clientId: string, assignments: Assignments, memberships: Memberships) {
  const owned = new Map<string, boolean>();
  function belongs(projectId: string, day: string) {
    const key = projectId + "\n" + day;
    let result = owned.get(key);
    if (result === undefined) owned.set(key, result = clientOnDate(memberships.get(projectId), day) === clientId);
    return result;
  }
  return basis.entries.every(([projectId, day]) => belongs(projectId, day)) &&
    [...basis.materials, ...basis.inherited].every(([, workspace, projectId, day]) => {
      const assignment = assignments.get(workspace);
      return !!assignment && !assignment.excluded && assignment.projectId === projectId && belongs(projectId, day);
    });
}

/** Seconds per project, and per local day within it, that belong to the client, from completed billable intervals. */
export function clientSeconds(work: readonly { projectId: string; start: string; end: string }[], clientId: string,
  firstDay: string, endDay: string, timeZone: string, memberships: Memberships) {
  const midnight = (day: Temporal.PlainDate) => day.toZonedDateTime(timeZone).epochMilliseconds;
  const from = midnight(Temporal.PlainDate.from(firstDay)), until = midnight(Temporal.PlainDate.from(endDay));
  const totals = new Map<string, Map<string, number>>();
  for (const row of work) {
    let start = Math.max(Date.parse(row.start), from);
    const end = Math.min(Date.parse(row.end), until);
    while (start < end) {
      const day = Temporal.Instant.fromEpochMilliseconds(start).toZonedDateTimeISO(timeZone).toPlainDate();
      const stop = Math.min(end, midnight(day.add({ days: 1 })));
      const date = day.toString();
      if (clientOnDate(memberships.get(row.projectId), date) === clientId) {
        const days = totals.get(row.projectId) ?? new Map<string, number>();
        totals.set(row.projectId, days.set(date, (days.get(date) ?? 0) + (stop - start) / 1000));
      }
      start = stop;
    }
  }
  return totals;
}
