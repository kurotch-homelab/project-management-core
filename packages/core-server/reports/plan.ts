import { Temporal } from "@js-temporal/polyfill";
import type { Pool, PoolClient } from "pg";
import type { ExtensionScope } from "../extensions/registry.ts";
import { indexMemberships, type ProjectMembership } from "../projects/membership.ts";
import { readWorkspaceAssignments } from "../sync/workspaces.ts";
import { selectMaterials, type ReportConfiguration } from "./materials.ts";
import type { ReportTarget } from "./postgres.ts";
import { generalInstructions, limits, promptDigest, reportPrompt, summaryPrompt, type ReportPromptContext } from "./prompts.ts";
import { clip, plain, redact } from "./redact.ts";
import { basisHolds, clientSeconds, emptyBasis, routeMaterials, type Assignments, type Basis, type MaterialRow,
  type Memberships, type RoutedMaterial, type Unused } from "./routing.ts";
import type { FinishContext, ReportVersion } from "./sections.ts";
import { chunks, fit, materialPieces } from "./selection.ts";

/** What the owner sees about the materials of a draft. */
export interface ReportSources {
  materials: number;
  /** Time entries with a description. */
  entries: number;
  /** Daily reports a monthly report was made from. */
  reports: number;
  /** Replies left out because of the length. */
  omitted: number;
  workspaces: string[];
  unused: Unused[];
}

export interface PlanInput {
  target: ReportTarget;
  scope: ExtensionScope;
  clientName: string;
  projectName(id: string): string;
  timeZone: string;
  reports: ReportConfiguration;
  memberships: readonly ProjectMembership[];
  /** The daily reports chosen when this monthly report was first planned. */
  versions?: readonly ReportVersion[] | null;
  /** Rows of the trusted material source, and completed billable intervals. */
  rows: readonly unknown[];
  work: readonly { projectId: string; start: string; end: string }[];
}

export type Plan = { kind: "empty"; sources: ReportSources } | {
  kind: "text"; final: boolean; step: string; prompt: string; digest: string; maxOutput: number; basis: Basis; sources: ReportSources;
  /** Present when the extension finishes the text. */
  finish?: FinishContext;
  /** Kept with the job, so every later text reads the same daily reports. */
  versions: readonly ReportVersion[];
};

const jobKey = "scope=$1 AND client_id=$2 AND extension_id=$3";
const params = (t: ReportTarget) => [t.scope, t.clientId, t.extensionId];

export function periodRange(period: string, timeZone: string) {
  const monthly = period.length === 7;
  const first = Temporal.PlainDate.from(monthly ? period + "-01" : period);
  const end = first.add(monthly ? { months: 1 } : { days: 1 });
  const instant = (day: Temporal.PlainDate) => new Date(day.toZonedDateTime(timeZone).epochMilliseconds);
  return { monthly, first, end, from: instant(first), until: instant(end) };
}

export async function routedMaterials(db: PoolClient, scope: string, clientId: string, period: string, timeZone: string,
  assignments: Assignments, memberships: Memberships) {
  const { from, until } = periodRange(period, timeZone);
  const { rows } = await db.query<MaterialRow & { receivedAt: Date }>(`SELECT id, workspace, at, kind, session, received_at AS "receivedAt"
    FROM public.report_materials WHERE scope=$1 AND at>=$2 AND at<$3 AND text IS NOT NULL ORDER BY at, id`, [scope, from, until]);
  return routeMaterials(rows, clientId, timeZone, assignments, memberships);
}

interface SavedReport { period: string; version: number; revision: number; body: string; approved: boolean; basis: Basis | null }

/** One text per period: the newest approved one, else the newest. */
async function savedReports(db: PoolClient, target: ReportTarget, periods: string, values: unknown[]): Promise<SavedReport[]> {
  const { rows } = await db.query<{ period: string; version: number; revision: number; body: string; approved: boolean; basis: Basis | null }>(`
    SELECT o.period, o.version, coalesce(r.revision, 1) AS revision, coalesce(r.body, o.body) AS body, r.approved_at IS NOT NULL AS approved, j.basis
    FROM public.report_originals o
    JOIN public.report_jobs j ON (j.scope,j.client_id,j.extension_id,j.id) = (o.scope,o.client_id,o.extension_id,o.job_id)
    LEFT JOIN public.report_revisions r ON (r.scope,r.client_id,r.extension_id,r.period,r.original_version)
      = (o.scope,o.client_id,o.extension_id,o.period,o.version)
    WHERE o.scope=$1 AND o.client_id=$2 AND o.extension_id=$3 AND o.period IN (${periods})
    ORDER BY o.period, (r.approved_at IS NOT NULL) DESC, o.version DESC, r.revision DESC NULLS LAST`, [...params(target), ...values]);
  const byPeriod = new Map<string, SavedReport>();
  for (const row of rows) if (!byPeriod.has(row.period)) byPeriod.set(row.period, row);
  return [...byPeriod.values()];
}

/** Exactly these versions. The first revision is the original, also while it has no row of its own. */
export async function reportVersions(db: Pool | PoolClient, target: ReportTarget, versions: readonly ReportVersion[]): Promise<SavedReport[]> {
  const { rows } = await db.query<SavedReport>(`
    SELECT o.period, o.version, pin.revision, coalesce(r.body, o.body) AS body, r.approved_at IS NOT NULL AS approved, j.basis
    FROM unnest($4::text[], $5::integer[], $6::integer[]) AS pin(period, version, revision)
    JOIN public.report_originals o USING (period, version)
    JOIN public.report_jobs j ON (j.scope,j.client_id,j.extension_id,j.id) = (o.scope,o.client_id,o.extension_id,o.job_id)
    LEFT JOIN public.report_revisions r ON (r.scope,r.client_id,r.extension_id,r.period,r.original_version,r.revision)
      = (o.scope,o.client_id,o.extension_id,o.period,o.version,pin.revision)
    WHERE o.scope=$1 AND o.client_id=$2 AND o.extension_id=$3 AND (r.revision IS NOT NULL OR pin.revision=1) ORDER BY o.period`,
  [...params(target), versions.map(row => row.date), versions.map(row => row.version), versions.map(row => row.revision)]);
  return rows;
}

/** Daily reports of a month that can stand in for its materials. One whose materials have moved to another client cannot. */
export async function usableReports(db: PoolClient, target: ReportTarget, month: string, assignments: Assignments, memberships: Memberships,
  versions?: readonly ReportVersion[] | null) {
  const saved = versions ? await reportVersions(db, target, versions) : await savedReports(db, target, `SELECT period FROM public.report_originals WHERE ${jobKey}
    AND length(period)=10 AND left(period,7)=$4`, [month]);
  return saved.filter(report => !report.basis || basisHolds(report.basis, target.clientId, assignments, memberships));
}

/**
 * The next text to write, decided from the current assignments each time. Texts already written are found by their
 * exact prompt, so a changed assignment makes only the affected ones again.
 */
export async function planNext(db: PoolClient, input: PlanInput): Promise<Plan> {
  const { target, scope, clientName, projectName, timeZone, reports } = input;
  const { clientId, period } = target;
  const { monthly, first, end } = periodRange(period, timeZone);
  const assignments = await readWorkspaceAssignments(db, scope);
  const memberships = indexMemberships(input.memberships);
  const routed = await routedMaterials(db, target.scope, clientId, period, timeZone, assignments, memberships);
  const described = selectMaterials(scope, clientId, period, timeZone, input.memberships, input.rows).input.materials.map(row => {
    const start = Temporal.Instant.from(row.start).toZonedDateTimeISO(timeZone).toPlainDate();
    const last = Temporal.Instant.from(row.end).subtract({ nanoseconds: 1 }).toZonedDateTimeISO(timeZone).toPlainDate();
    const days = [start.toString()];
    for (let day = start; Temporal.PlainDate.compare(day, last) < 0;) days.push((day = day.add({ days: 1 })).toString());
    return { projectId: row.projectId, text: clip(redact(plain(row.text), "（パス）"), 4000), days };
  });
  const daily = new Map((monthly ? await usableReports(db, target, period, assignments, memberships, input.versions) : []).map(report => [report.period, report]));
  const chosen = [...daily.values()].map(({ period: date, version, revision }) => ({ date, version, revision }));
  const versions = input.versions ?? chosen;

  const used = routed.used.filter(row => !daily.has(row.day));
  const entries = described.filter(row => !daily.has(row.days[0]));
  const sources: ReportSources = { materials: used.length, entries: entries.length, reports: daily.size, omitted: 0,
    workspaces: [...new Set(used.map(row => row.workspace))].sort(), unused: routed.unused };
  const basis = emptyBasis();

  const seconds = clientSeconds(input.work, clientId, first.toString(), end.toString(), timeZone, memberships);
  const activity = new Map([...seconds].map(([id, days]) => [id, new Map(days)]));
  function active(id: string, day: string) {
    // A note can begin before the period or a saved report can mention another day.
    if (day < first.toString() || day >= end.toString()) return;
    const days = activity.get(id) ?? new Map<string, number>();
    activity.set(id, days.set(day, days.get(day) ?? 0));
  }
  for (const row of used) active(row.projectId, row.day);
  for (const row of entries) for (const day of row.days) active(row.projectId, day);
  for (const { basis: saved } of daily.values()) {
    for (const [, , id, day] of [...saved?.materials ?? [], ...saved?.inherited ?? []]) active(id, day);
    for (const [id, day] of saved?.entries ?? []) active(id, day);
  }
  const projects = [...activity].map(([id, days]) => ({ id, name: projectName(id), seconds: [...days.values()].reduce((sum, value) => sum + value, 0),
    days: [...days].map(([date, value]) => ({ date, seconds: value })).sort((a, b) => a.date < b.date ? -1 : 1) }))
    .sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : 1));
  // Numbered by ID, so that registering more time does not renumber the texts already written.
  const order = reports.finish && projects.map(project => project.id).sort();
  const label = (id: string) => order ? `P${order.indexOf(id) + 1} ${projectName(id)}` : projectName(id);

  async function write(step: string, prompt: string, final: boolean, maxOutput: number): Promise<Plan & { kind: "text" }> {
    return { kind: "text", final, step, prompt, digest: promptDigest(prompt), maxOutput, basis, sources, versions };
  }
  /** The text that answers the prompt, or the step that has to write it first. */
  async function summary(step: string, title: string, text: string): Promise<string | Plan> {
    const prompt = summaryPrompt(clientName, title, text, !!order);
    const { rows: [saved] } = await db.query<{ body: string }>(
      `SELECT body FROM public.report_summaries WHERE ${jobKey} AND prompt_digest=$4`, [...params(target), promptDigest(prompt)]);
    return saved?.body ?? write(step, prompt, false, limits.summaryOutput);
  }
  async function summaries(step: string, title: string, parts: readonly string[]): Promise<string | Plan> {
    if (parts.length <= 1) return parts[0] ?? "";
    const texts: string[] = [];
    for (const [index, part] of parts.entries()) {
      const text = await summary(`${step}/${index + 1}`, `${title}（${index + 1}/${parts.length}）`, part);
      if (typeof text !== "string") return text;
      texts.push(text);
    }
    return texts.join("\n\n");
  }
  /** The materials of one day within the limits. */
  async function gather(day: string): Promise<string | Plan> {
    const rows = used.filter(row => row.day === day);
    const notes = entries.filter(row => row.days[0] === day);
    const { rows: texts } = await db.query<{ id: string; text: string }>(
      "SELECT id, text FROM public.report_materials WHERE scope=$1 AND id=ANY($2) AND text IS NOT NULL", [target.scope, rows.map(row => row.id)]);
    const byId = new Map(texts.map(row => [row.id, row.text]));
    const shown: (RoutedMaterial & { text: string })[] = rows.flatMap(row => byId.has(row.id) ? [{ ...row, text: byId.get(row.id)! }] : []);
    const pieces = materialPieces(shown, notes, label, timeZone);
    const { parts, omitted, kept } = fit(pieces);
    const ids = new Set(kept.map(index => pieces[index].id));
    for (const row of shown) if (ids.has(row.id)) basis.materials.push([row.id, row.workspace, row.projectId, row.day]);
    for (const note of notes) for (const date of note.days) basis.entries.push([note.projectId, date]);
    sources.omitted += omitted;
    return summaries(day, `${day} の記録`, parts);
  }

  let text: string | Plan;
  if (!monthly) {
    text = await gather(period);
  } else {
    const days: string[] = [];
    for (let date = first; Temporal.PlainDate.compare(date, end) < 0; date = date.add({ days: 1 })) {
      const day = date.toString();
      const report = daily.get(day);
      if (report) {
        if (report.basis) {
          basis.inherited.push(...report.basis.materials, ...report.basis.inherited);
          basis.entries.push(...report.basis.entries);
        }
        days.push(`【${day} の日報】\n${report.body}`);
        continue;
      }
      let gathered = await gather(day);
      if (typeof gathered !== "string") return gathered;
      if (!gathered) continue;
      if (used.some(row => row.day === day)) gathered = await summary(day, `${day} の記録`, gathered);
      if (typeof gathered !== "string") return gathered;
      days.push(`【${day} の記録の要約】\n${gathered}`);
    }
    text = await summaries(period, `${period} の日報`, chunks(days, limits.materials));
  }
  if (typeof text !== "string") return text;
  // Without a project there is nothing an extension could finish.
  if (!text || order?.length === 0) return { kind: "empty", sources };

  const approved = (await savedReports(db, target, monthly ? "$4"
    : `SELECT DISTINCT period FROM public.report_revisions WHERE ${jobKey} AND approved_at IS NOT NULL
       AND length(period)=10 AND period<$4 ORDER BY period DESC LIMIT 12`,
  [monthly ? first.subtract({ months: 1 }).toString().slice(0, 7) : period]))
    .filter(report => report.approved && (!report.basis || basisHolds(report.basis, clientId, assignments, memberships)));
  const samples = approved.reverse().slice(0, monthly ? 1 : 3).map(report => clip(report.body, limits.sample));
  const context: ReportPromptContext = { clientId, clientName, period, kind: monthly ? "monthly" : "daily", projects, samples,
    reports: [...daily.values()].map(({ period: date, body, approved }) => ({ date, body, approved })),
    instructions: generalInstructions(monthly ? "monthly" : "daily", !!order) };
  const prompt = await reportPrompt(context, text, sources.omitted, reports.prompt, order);
  return { ...await write(period, prompt, true, monthly ? limits.monthlyOutput : limits.dailyOutput), ...(order && { finish: { order, versions: chosen,
    context: { ...context, reports: context.reports.map(report => ({ ...report, body: "" })) } } }) };
}

/** Whether a text made from this basis may still be used for the client. Deleted materials count as gone. */
export async function basisCurrent(db: PoolClient, target: ReportTarget, scope: ExtensionScope, basis: Basis, memberships: readonly ProjectMembership[]) {
  const ids = basis.materials.map(([id]) => id);
  const { rows: [{ count }] } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM public.report_materials WHERE scope=$1 AND id=ANY($2) AND text IS NOT NULL", [target.scope, ids]);
  return count === new Set(ids).size &&
    basisHolds(basis, target.clientId, await readWorkspaceAssignments(db, scope), indexMemberships(memberships));
}

/** The projects and days of bullets, so a later monthly report can check them. */
export function entryBasis(materials: readonly { projectId: string; start: string; end: string }[], timeZone: string): Basis {
  const basis = emptyBasis();
  for (const row of materials) {
    const last = Temporal.Instant.from(row.end).subtract({ nanoseconds: 1 }).toZonedDateTimeISO(timeZone).toPlainDate();
    for (let day = Temporal.Instant.from(row.start).toZonedDateTimeISO(timeZone).toPlainDate();
      Temporal.PlainDate.compare(day, last) <= 0; day = day.add({ days: 1 })) basis.entries.push([row.projectId, day.toString()]);
  }
  return basis;
}
