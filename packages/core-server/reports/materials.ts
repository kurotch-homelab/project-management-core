import { Temporal } from "@js-temporal/polyfill";
import { isContractMonth } from "../contracts/index.ts";
import type { ExtensionScope } from "../extensions/registry.ts";
import type { BuildReportPrompt, ReportProject } from "./prompts.ts";
import type { SplitReport, WriteReportText } from "./parts.ts";
import type { FinishReport } from "./sections.ts";
import { ExtensionFailure } from "./queue.ts";
import { validDate } from "../projects/history.ts";
import { describedKey, instant, localDays, sourceRow, type EntryRef } from "./entries.ts";
import { clientOnDate, indexMemberships, type ProjectMembership } from "../projects/membership.ts";

export interface ReportInput {
  clientId: string;
  period: string;
  /** Described time entries that lie within the period. */
  materials: { projectId: string; start: string; end: string; text: string }[];
  /**
   * All registered time of the client in the period, also of entries without a description, the same as `prompt` and
   * `finish` get. Take the seconds of a report from here.
   */
  projects: readonly ReportProject[];
}

/** Trusted, local application adapters. Text access has its own explicit client/month grant. */
export interface ReportConfiguration {
  months(scope: Readonly<ExtensionScope>, clientId: string): readonly string[];
  /**
   * Changes with every release of the extension. A draft that failed for good is tried again only when it does. Without
   * it the source of these functions is compared, which does not show a change in what they call.
   */
  version?: string;
  /**
   * Trusted material source. When omitted, the server reads the owner's completed billable
   * solidtime entries of the selected connection and uses each entry's own description. It is called while the choices
   * of the owner are locked, and given up after five seconds. The registered time is always read from solidtime.
   */
  read?(scope: Readonly<ExtensionScope>, period: string, signal?: AbortSignal): Promise<readonly unknown[]>;
  generate?(input: ReportInput): string | Promise<string>;
  /** The format of reports written by a device. The core adds its rules, the materials and the answer format. */
  prompt?: BuildReportPrompt;
  /** Builds the saved text from what a device wrote per project. Reports made by `generate` do not pass through it. */
  finish?: FinishReport;
  /** Tells what the program put into a saved text from what the owner may write. Without it the whole text is the owner's. */
  split?: SplitReport;
  /** The other direction, for what the owner writes. Without it a text that looks like a part of the program is refused. */
  write?: WriteReportText;
}

export function reportMonths(reports: ReportConfiguration, scope: ExtensionScope, clientId: string) {
  let months: unknown;
  // Grants can come from elsewhere, so an error may pass.
  try { months = reports.months(scope, clientId); } catch { throw new ExtensionFailure("extensionFailed", false); }
  if (!Array.isArray(months) || !months.every(isContractMonth)) throw new ExtensionFailure("extensionFailed", true);
  return [...new Set(months)].sort();
}

export function validPeriod(value: string) {
  return isContractMonth(value) || validDate(value);
}

export function selectMaterials(scope: ExtensionScope, clientId: string, period: string, timeZone: string,
  memberships: readonly ProjectMembership[], rows: readonly unknown[]) {
  if (!validPeriod(period) || !Array.isArray(rows)) throw new Error("Invalid report source");
  const monthly = period.length === 7;
  const first = Temporal.PlainDate.from(monthly ? period + "-01" : period);
  const limit = first.add(monthly ? { months: 1 } : { days: 1 });
  const from = first.toZonedDateTime(timeZone).epochNanoseconds;
  const until = limit.toZonedDateTime(timeZone).epochNanoseconds;
  const projects = indexMemberships(memberships);
  const materials: ReportInput["materials"] = [];
  /** How to find each material again in its source. An extension does not get it. */
  const records: EntryRef[] = [];
  for (const row of rows) {
    if (!sourceRow(row, scope) || (row.clientId !== undefined && row.clientId !== clientId) ||
        typeof row.projectId !== "string" || typeof row.text !== "string" || !row.text.trim()) continue;
    const start = instant(row.start);
    const end = instant(row.end);
    if (!start || !end || start.epochNanoseconds < from || end.epochNanoseconds > until ||
        start.epochNanoseconds >= end.epochNanoseconds) continue;
    const periods = projects.get(row.projectId);
    const days = localDays(start, end, timeZone);
    if (!days.every(day => clientOnDate(periods, day) === clientId)) continue;
    materials.push({ projectId: row.projectId, start: start.toString(), end: end.toString(), text: row.text });
    records.push([describedKey(row), row.projectId, days]);
  }
  return { materials, records, excluded: rows.length - materials.length };
}

export function localDraft({ period, materials }: Pick<ReportInput, "period" | "materials">) {
  const heading = period + (period.length === 7 ? " 月報" : " 日報");
  return [heading, ...(materials.length ? materials.map(row => "・" + row.text) : ["対象の素材はありません。"])].join("\n");
}
