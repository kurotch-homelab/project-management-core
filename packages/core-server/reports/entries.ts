import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import type { ExtensionScope } from "../extensions/registry.ts";
import { validDate } from "../projects/history.ts";
import { ExtensionFailure, Later, type Cause } from "./queue.ts";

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

/** Where the time entries of a connection come from. There is no other way to them, so every draft counts the same time. */
export interface EntrySource<Session> {
  /** In place of the usual limit. */
  limitMs?: number;
  /**
   * Without any lock and limit: when the entries began that reach into the period from long before it. They are rare,
   * and only a look through the whole history finds them.
   */
  prepare(session: Session, period: string): Promise<readonly string[]>;
  /** The entries of the period, and those found before, as they are now. */
  read(session: Session, period: string, early: readonly string[], signal: AbortSignal): Promise<EntryData>;
}

/** Reads once, with all locks held. An extension may have rows of its own. The registered time never comes from it. */
export async function readEntries<Session extends { scope: ExtensionScope }>(source: EntrySource<Session>, own: OwnRows | undefined, session: Session, period: string,
  early: readonly string[], /** Learns what could be read. */ passed: Set<Cause> = new Set()): Promise<EntryData> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined, base: EntryData | undefined;
  const reading = (async () => {
    const rows = own && ownRows(own, session.scope, period, controller.signal);
    rows?.catch(() => {});
    try { base = await source.read(session, period, early, controller.signal); } catch { throw new Later("sourceUnavailable"); }
    passed.add("source");
    if (!rows) return base;
    const described = await rows;
    passed.add("extensionRead");
    return { ...base, rows: described };
  })();
  reading.catch(() => {});
  try {
    return await Promise.race([reading, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(base ? new ExtensionFailure("extensionReadFailed", false) : new Later("sourceUnavailable")), source.limitMs ?? readLimitMs);
    })]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export type OwnRows = (scope: Readonly<ExtensionScope>, period: string, signal?: AbortSignal) => Promise<readonly unknown[]>;
/** A mistake in the code fails the same way every time. Anything else may be the service behind it. */
async function ownRows(read: OwnRows, scope: ExtensionScope, period: string, signal: AbortSignal) {
  let rows: unknown;
  try { rows = await read(scope, period, signal); } catch (error) {
    const mistake = error instanceof ReferenceError || (error instanceof TypeError && error.cause === undefined && !/fetch failed|network/i.test(error.message));
    throw new ExtensionFailure("extensionReadFailed", mistake);
  }
  if (!Array.isArray(rows)) throw new ExtensionFailure("extensionReadFailed", true);
  return rows as readonly unknown[];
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
