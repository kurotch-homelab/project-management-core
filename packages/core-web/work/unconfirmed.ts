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

/** Other months return confirmed clients only. The project list still tells which projects cannot be in them. */
export function unconfirmedProjects(projects: readonly { periods: readonly { from: string }[] }[], month: string): Unconfirmed | null {
  const count = projects.filter(({ periods }) => !periods.length || periods.every(period => period.from > month + "-01")).length;
  return count === 0 ? null : { projects: count, seconds: null, withoutProjectSeconds: 0 };
}
