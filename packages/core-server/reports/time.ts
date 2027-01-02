import { clientOnDate } from "../projects/membership.ts";
import { instant, localDays, workKey, type EntryRef, type WorkRow } from "./entries.ts";
import type { ReportProject } from "./prompts.ts";
import { clientSeconds } from "./routing.ts";
import type { Routing } from "./standing.ts";

export interface RegisteredTime {
  /** Every project of the client with time in the period, and those named in `active`, the longest time first. */
  projects: ReportProject[];
  /** Every time entry that was counted. */
  records: EntryRef[];
}

/**
 * The registered time of a client, per project and local day. Prompts, bullets, finished texts and the later check of a
 * saved draft all take it from here. `active` adds days without time, such as those with materials alone.
 */
export function registeredTime(work: readonly WorkRow[], clientId: string, { first, end }: { first: string; end: string }, timeZone: string, routing: Routing,
  active: Iterable<readonly [projectId: string, day: string]>, projectName: (id: string) => string): RegisteredTime {
  const days = clientSeconds(work, clientId, first, end, timeZone, routing.memberships);
  for (const [projectId, day] of active) {
    // A note can begin before the period, and a saved report can mention another day.
    if (day < first || day >= end) continue;
    const known = days.get(projectId) ?? new Map<string, number>();
    days.set(projectId, known.set(day, known.get(day) ?? 0));
  }
  const records = work.flatMap((row): EntryRef[] => {
    const start = instant(row.start), stop = instant(row.end);
    if (!start || !stop) return [];
    const covered = localDays(start, stop, timeZone);
    return covered.some(day => day >= first && day < end && clientOnDate(routing.memberships.get(row.projectId), day) === clientId) ? [[workKey(row), row.projectId, covered]] : [];
  });
  return { records, projects: [...days].map(([id, seconds]) => ({ id, name: projectName(id), seconds: [...seconds.values()].reduce((sum, value) => sum + value, 0),
    days: [...seconds].map(([date, value]) => ({ date, seconds: value })).sort((a, b) => a.date < b.date ? -1 : 1) }))
    .sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : 1)) };
}

/** Project, local day and seconds. Days without time are left out. */
export const hoursOf = (projects: readonly ReportProject[]) => projects.flatMap(({ id, days }) =>
  days.filter(day => day.seconds > 0).map(({ date, seconds }): [string, string, number] => [id, date, seconds])).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : 1);
