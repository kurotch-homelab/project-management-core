import type { ProjectChange } from "@project-management/core-server/projects";

export type Outcome = "saved" | "conflict" | "refused" | "unknown" | "notSent";

/**
 * Send one change per project, in order. A single conflict is that project's own result, but a changed
 * session, connection or organization, or an answer that never arrived, leaves the rest unsent.
 */
export async function confirmAll(changes: readonly ProjectChange[], options: {
  send(change: ProjectChange): Promise<number>;
  /** Read the view again and compare it with the one that was reviewed. */
  sameView(): Promise<boolean>;
  /** Called before each request with the results so far. Return false to send nothing more. */
  proceed(results: ReadonlyMap<string, Outcome>): boolean;
}) {
  const results = new Map<string, Outcome>(changes.map(change => [change.projectId, "notSent"]));
  for (const change of changes) {
    if (!options.proceed(new Map(results))) break;
    const status = await options.send(change).catch(() => 0);
    if (status === 204) results.set(change.projectId, "saved");
    else if (status === 400) results.set(change.projectId, "refused");
    else if (status === 409) {
      results.set(change.projectId, "conflict");
      if (!await options.sameView().catch(() => false)) break;
    } else {
      // 401 and 403 are refused before anything is written. Any other answer may follow a commit.
      results.set(change.projectId, status === 401 || status === 403 ? "refused" : "unknown");
      break;
    }
  }
  return results;
}
