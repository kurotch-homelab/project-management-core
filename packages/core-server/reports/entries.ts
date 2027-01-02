import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { ExtensionScope } from "../extensions/registry.ts";
import { validDate } from "../projects/history.ts";

/** One time entry a text has shown: how to find it again, its project, and all local days it covers. */
export type EntryRef = [string, string, string[]];
export interface WorkRow { id: string; projectId: string; start: string; end: string }
export interface EntryData { rows: readonly unknown[]; work: readonly WorkRow[] }
/** The time entries as they are where they are kept. */
export type Entries = ReadonlyMap<string, { projectId: string; days: readonly string[] }>;

const instantPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:Z|[+-]\d\d:\d\d)$/;
export function instant(value: unknown) {
  if (typeof value !== "string" || !instantPattern.test(value) || !validDate(value.slice(0, 10))) return null;
  try { return Temporal.Instant.from(value); } catch { return null; }
}

export function localDays(start: Temporal.Instant, end: Temporal.Instant, timeZone: string) {
  const last = end.subtract({ nanoseconds: 1 }).toZonedDateTimeISO(timeZone).toPlainDate();
  const days: string[] = [];
  for (let day = start.toZonedDateTimeISO(timeZone).toPlainDate(); Temporal.PlainDate.compare(day, last) <= 0; day = day.add({ days: 1 })) days.push(day.toString());
  return days;
}

export function sourceRow(value: unknown, scope: ExtensionScope): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.issuer === scope.issuer && row.subject === scope.subject && row.connectionId === scope.connectionId &&
    row.organizationId === scope.organizationId && row.userId === scope.userId && row.memberId === scope.memberId;
}

/** A source without IDs is recognized by its content, so any change there makes it another entry. */
export const describedKey = (row: Record<string, unknown>) => typeof row.id === "string" ? "r:" + row.id
  : "h:" + createHash("sha256").update(JSON.stringify([row.projectId, row.start, row.end, row.text])).digest("hex");
export const workKey = (row: WorkRow) => "w:" + row.id;

/** How long a report may hold its locks for the other service. */
export const readLimitMs = 5000;

/** Gives up after the limit, whether or not the source reacts to the signal. */
export async function withinLimit<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const reading = read(controller.signal);
  reading.catch(() => {});
  try {
    return await Promise.race([reading, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Time entries took too long")), readLimitMs); })]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** An entry that is missing here was deleted, or is not the owner's any more. */
export function currentEntries({ rows, work }: EntryData, scope: ExtensionScope, clientId: string, timeZone: string): Entries {
  const entries = new Map<string, { projectId: string; days: string[] }>();
  function add(key: string, projectId: unknown, from: unknown, until: unknown) {
    const start = instant(from), end = instant(until);
    if (typeof projectId === "string" && start && end && Temporal.Instant.compare(start, end) < 0) entries.set(key, { projectId, days: localDays(start, end, timeZone) });
  }
  for (const row of rows) {
    if (sourceRow(row, scope) && (row.clientId === undefined || row.clientId === clientId)) add(describedKey(row), row.projectId, row.start, row.end);
  }
  for (const row of work) add(workKey(row), row.projectId, row.start, row.end);
  return entries;
}
