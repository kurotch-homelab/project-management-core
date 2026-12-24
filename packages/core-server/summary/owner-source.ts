import type { connectionSettings } from "../auth/connection.ts";
import { readSolidtime } from "../solidtime/index.ts";
import { readProjectCatalog, readScopedMemberships, type ProjectSession } from "../projects/index.ts";

type Connection = NonNullable<Awaited<ReturnType<ReturnType<typeof connectionSettings>["selectedConnection"]>>>;

export async function ownerSummarySource(connection: Connection, historyStore: ProjectSession["store"] | null,
  options: { asOf?: string; catalogOnly?: boolean } = {}) {
  const records = options.catalogOnly ? null : await readSolidtime(connection);
  const snapshot = records ? { ...records, connectionId: connection.connectionId } : await readProjectCatalog(connection);
  const asOf = options.asOf ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const { memberId, organizationId, connectionId, clients } = snapshot;
  const session = historyStore && { catalog: snapshot, scope: { memberId, organizationId, connectionId, userId: snapshot.userId },
    store: historyStore, timeZone: "Asia/Tokyo", asOf };
  return {
    userId: snapshot.userId,
    context: { memberId, organizationId, connectionId, asOf,
      timeZone: "Asia/Tokyo", weekStartsOn: "monday" as const },
    clients,
    async readRecords() {
      const projects = session ? await readScopedMemberships(session, session) : [];
      const snapshot = records ?? await readSolidtime(connection);
      return { entries: snapshot.calculationEntries, projects,
        archivedProjectIds: new Set(snapshot.projects.filter(p => p.archived).map(p => p.id)) };
    },
    async readDeviceActivity() { return { status: "unconnected" as const }; },
  };
}
