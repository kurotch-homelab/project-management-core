import type { ProjectSession } from "./index.ts";
import { checkChange, ProjectError, sameScope, type SavedHistory } from "./history.ts";

/** A single-user, explicitly enabled fixture. Only the demo process owns these in-memory rows. */
export function createProjectDemo(): ProjectSession {
  const scope = { connectionId: "demo-source", organizationId: "demo-org", userId: "demo-user", memberId: "member-self" };
  const histories = new Map<string, SavedHistory>([
    ["dev", { projectId: "dev", version: 1, changes: { "2025-11-01": "a" } }],
    ["care", { projectId: "care", version: 1, changes: { "2025-12-01": "a", "2025-12-18": null } }],
  ]);
  return {
    scope, asOf: "2025-12-23T15:30:00Z", timeZone: "Asia/Tokyo",
    catalog: { ...scope, clients: [
      { id: "a", name: "A社", archived: false }, { id: "b", name: "B社", archived: false },
    ], projects: [
      { id: "dev", name: "開発", clientId: "b", defaultBillable: true, archived: false },
      { id: "care", name: "保守", clientId: "a", defaultBillable: true, archived: false },
      { id: "new", name: "開発", clientId: "a", defaultBillable: false, archived: false },
    ] },
    store: {
      async list(owner) {
        if (!sameScope(owner, scope)) throw new Error("Unknown demo scope");
        return structuredClone([...histories.values()]);
      },
      async confirm(owner, change) {
        checkChange(scope, change);
        if (!sameScope(owner, scope)) throw new ProjectError("versionConflict");
        const previous = histories.get(change.projectId);
        if ((previous?.version ?? 0) !== change.version) throw new ProjectError("versionConflict");
        histories.set(change.projectId, { projectId: change.projectId, version: change.version + 1,
          changes: { ...previous?.changes, [change.from]: change.clientId } });
      },
    },
  };
}
