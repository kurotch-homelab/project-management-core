/** Membership dates use the local calendar of the authenticated aggregation source. */
export interface Membership {
  clientId: string;
  from: string;
  untilExclusive: string | null;
}

export type ProjectMembership = Membership & { id: string };

export function indexMemberships(memberships: readonly ProjectMembership[]) {
  const byProject = new Map<string, ProjectMembership[]>();
  for (const membership of memberships) {
    const periods = byProject.get(membership.id);
    if (periods) periods.push(membership);
    else byProject.set(membership.id, [membership]);
  }
  return byProject;
}

export function clientOnDate(periods: readonly Membership[] | undefined, date: string) {
  let clientId: string | null = null;
  for (const period of periods ?? []) {
    if (period.from > date || (period.untilExclusive !== null && date >= period.untilExclusive)) continue;
    if (clientId !== null && clientId !== period.clientId) return null;
    clientId = period.clientId;
  }
  return clientId;
}
