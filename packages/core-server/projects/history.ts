import { clientOnDate, indexMemberships, type Membership, type ProjectMembership } from "./membership.ts";
export type { Membership } from "./membership.ts";

export interface ProjectScope {
  connectionId: string;
  organizationId: string;
  memberId: string;
  userId: string;
}

export interface ProjectChange {
  scope: ProjectScope;
  projectId: string;
  from: string;
  clientId: string | null;
  version: number;
}

export interface SavedHistory {
  projectId: string;
  version: number;
  /** A null change point ends a membership and opens a gap. */
  changes: Record<string, string | null>;
}

export interface ProjectStore {
  list(scope: ProjectScope): Promise<SavedHistory[]>;
  confirm(scope: ProjectScope, change: ProjectChange, checkAccess?: () => void): Promise<void>;
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
}

const scopeKeys = ["connectionId", "organizationId", "memberId", "userId"] as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validScope(value: unknown): value is ProjectScope {
  return record(value) && Object.keys(value).length === scopeKeys.length &&
    scopeKeys.every(key => validId(value[key]));
}

export function sameScope(left: ProjectScope, right: ProjectScope) {
  return scopeKeys.every(key => left[key] === right[key]);
}

export class ProjectError extends Error {
  readonly code: "invalidInput" | "versionConflict";
  constructor(code: ProjectError["code"]) {
    super(code);
    this.code = code;
  }
}

export function checkChange(scope: ProjectScope, value: unknown): asserts value is ProjectChange {
  if (!validScope(scope) || !record(value) || !validScope(value.scope) ||
      Object.keys(value).length !== 5 || !validId(value.projectId) ||
      !validDate(value.from) || !(value.clientId === null || validId(value.clientId)) ||
      typeof value.version !== "number" || !Number.isSafeInteger(value.version) ||
      value.version < 0 || value.version >= Number.MAX_SAFE_INTEGER) {
    throw new ProjectError("invalidInput");
  }
  if (!sameScope(scope, value.scope)) throw new ProjectError("versionConflict");
}

export function timeline(changes: SavedHistory["changes"]): (Omit<Membership, "clientId"> & { clientId: string | null })[] {
  const dates = Object.keys(changes).sort();
  return dates.map((from, index) => {
    const clientId = changes[from];
    if (!validDate(from) || !(clientId === null || validId(clientId))) throw new Error("Invalid saved history");
    return { clientId, from, untilExclusive: dates[index + 1] ?? null };
  });
}

/** Attribute the aggregation's billable, local-day slices without dropping the original project or seconds. */
export function attributeProjectDays(
  projects: readonly ProjectMembership[],
  rows: readonly { date: string; projectId: string | null; seconds: number }[],
) {
  for (const project of projects) {
    if (!validId(project.id) || !validId(project.clientId) || !validDate(project.from) ||
        (project.untilExclusive !== null && (!validDate(project.untilExclusive) || project.untilExclusive <= project.from))) {
      throw new RangeError("Invalid membership");
    }
  }
  const byProject = indexMemberships(projects);
  for (const periods of byProject.values()) {
    periods.sort((a, b) => a.from.localeCompare(b.from));
    for (let i = 1; i < periods.length; i++) {
      const end = periods[i - 1].untilExclusive;
      if (end === null || periods[i].from < end) throw new RangeError("Overlapping memberships");
    }
  }
  const breakdown = new Map<string, { date: string; clientId: string | null; projectId: string | null; seconds: number }>();
  for (const { date, projectId, seconds } of rows) {
    if (!validDate(date) || !(projectId === null || validId(projectId)) || !Number.isSafeInteger(seconds) || seconds < 0) {
      throw new RangeError("Invalid daily work");
    }
    const key = JSON.stringify([date, projectId]);
    const previous = breakdown.get(key);
    if (previous) {
      previous.seconds += seconds;
      if (!Number.isSafeInteger(previous.seconds)) throw new RangeError("Daily work exceeds safe range");
    } else {
      const clientId = projectId === null ? null : clientOnDate(byProject.get(projectId), date);
      breakdown.set(key, { date, clientId, projectId, seconds });
    }
  }
  return [...breakdown.values()];
}
