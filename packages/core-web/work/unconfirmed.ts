import type { Unconfirmed, WorkRow } from "./contracts.ts";

/** What the summary's own rows leave out of the client totals. */
export function unconfirmedRows(rows: readonly WorkRow[]): Unconfirmed | null {
  const left = rows.filter(row => row.clientId === null);
  const sum = (part: WorkRow[]) => part.reduce((total, row) => total + row.seconds, 0);
  const inProjects = left.filter(row => row.projectId !== null);
  return left.length === 0 ? null : {
    projects: new Set(inProjects.map(row => row.projectId)).size,
    seconds: sum(inProjects),
    withoutProjectSeconds: sum(left.filter(row => row.projectId === null)),
  };
}

interface Period { from: string; untilExclusive: string | null; clientId: string | null }

/** Whether a client is confirmed on every day of the month. The periods are in order and follow each other. */
function covered(periods: readonly Period[], month: string) {
  const [year, number] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year!, number!, 1)).toISOString().slice(0, 10);
  const during = periods.filter(({ from, untilExclusive }) => from < next && (untilExclusive === null || untilExclusive > month + "-01"));
  return during.length > 0 && during[0]!.from <= month + "-01" && during.every(period => period.clientId !== null);
}

/** Other months return confirmed clients only. The project list still tells which projects can be missing from them. */
export function unconfirmedProjects(projects: readonly { periods: readonly Period[] }[], month: string): Unconfirmed | null {
  const count = projects.filter(({ periods }) => !covered(periods, month)).length;
  return count === 0 ? null : { projects: count, seconds: null, withoutProjectSeconds: 0 };
}
