import { Temporal } from "@js-temporal/polyfill";
import { isContractMonth } from "../contracts/index.ts";
import type { ExtensionScope } from "../extensions/registry.ts";
import type { BuildReportPrompt } from "./prompts.ts";
import type { FinishReport } from "./sections.ts";
import { validDate } from "../projects/history.ts";
import { describedKey, instant, localDays, sourceRow, type EntryRef } from "./entries.ts";
import { clientOnDate, indexMemberships, type ProjectMembership } from "../projects/membership.ts";

export interface ReportInput {
  clientId: string;
  period: string;
  materials: { projectId: string; start: string; end: string; text: string }[];
}

/** Trusted, local application adapters. Text access has its own explicit client/month grant. */
export interface ReportConfiguration {
  months(scope: Readonly<ExtensionScope>, clientId: string): readonly string[];
  /**
   * Trusted material source. When omitted, the server reads the owner's completed billable
   * solidtime entries of the selected connection and uses each entry's own description. It is called while the choices of the owner are locked, and given up after five seconds.
   */
  read?(scope: Readonly<ExtensionScope>, period: string, signal?: AbortSignal): Promise<readonly unknown[]>;
  generate?(input: ReportInput): string | Promise<string>;
  /** The format of reports written by a device. The core adds its rules, the materials and the answer format. */
  prompt?: BuildReportPrompt;
  /** Builds the saved text from what a device wrote per project. Reports made by `generate` do not pass through it. */
  finish?: FinishReport;
}

export function reportMonths(reports: ReportConfiguration, scope: ExtensionScope, clientId: string) {
  const months = reports.months(scope, clientId);
  if (!Array.isArray(months) || !months.every(isContractMonth)) throw new Error("Invalid report grant");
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
  return { input: { clientId, period, materials }, records, excluded: rows.length - materials.length };
}

export function localDraft({ period, materials }: ReportInput) {
  const heading = period + (period.length === 7 ? " 月報" : " 日報");
  return [heading, ...(materials.length ? materials.map(row => "・" + row.text) : ["対象の素材はありません。"])].join("\n");
}
