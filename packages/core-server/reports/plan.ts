import { Temporal } from "@js-temporal/polyfill";
import type { Pool, PoolClient } from "pg";
import type { ExtensionScope } from "../extensions/registry.ts";
import { selectMaterials, type ReportConfiguration } from "./materials.ts";
import type { ReportTarget } from "./postgres.ts";
import { generalInstructions, limits, promptDigest, reportPrompt, summaryPrompt, type ReportPromptContext } from "./prompts.ts";
import { clip, plain, redact } from "./redact.ts";
import { clientSeconds, routeMaterials, type MaterialRow, type RoutedMaterial, type Unused } from "./routing.ts";
import type { FinishContext, ReportVersion } from "./sections.ts";
import { reusable, RouteSet, type Basis, type Routing, type UsedReport } from "./standing.ts";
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
  /** Read under the lock of the owner, which the caller keeps until the text is handed out. */
  routing: Routing;
  /** The months this client is granted now. */
  months: readonly string[];
  setting: number;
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
  { assignments, memberships }: Routing) {
  const { from, until } = periodRange(period, timeZone);
  const { rows } = await db.query<MaterialRow & { receivedAt: Date }>(`SELECT id, workspace, at, kind, session, received_at AS "receivedAt"
    FROM public.report_materials WHERE scope=$1 AND at>=$2 AND at<$3 AND text IS NOT NULL ORDER BY at, id`, [scope, from, until]);
  return routeMaterials(rows, clientId, timeZone, assignments, memberships);
}

interface SavedReport { period: string; version: number; revision: number; body: string; approved: boolean; basis: unknown }

/** One text per period: the newest approved one, else the newest. */
async function savedReports(db: PoolClient, target: ReportTarget, periods: string, values: unknown[]): Promise<SavedReport[]> {
  const { rows } = await db.query<{ period: string; version: number; revision: number; body: string; approved: boolean; basis: unknown }>(`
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

/** Daily reports of a month that can stand in for its materials. */
export async function usableReports(db: PoolClient, target: ReportTarget, month: string, routing: Routing, months: readonly string[],
  versions?: readonly ReportVersion[] | null) {
  const saved = versions ? await reportVersions(db, target, versions) : await savedReports(db, target, `SELECT period FROM public.report_originals WHERE ${jobKey}
    AND length(period)=10 AND left(period,7)=$4`, [month]);
  return saved.filter((report): report is SavedReport & { basis: Basis } => reusable(report.basis, target.clientId, routing, report.period, months));
}

/**
 * The next text to write, decided from the current assignments each time. Texts already written are found by their
 * exact prompt, so a changed assignment makes only the affected ones again.
 */
export async function planNext(db: PoolClient, input: PlanInput): Promise<Plan> {
  const { target, scope, clientName, projectName, timeZone, reports, routing, months } = input;
  const { clientId, period } = target;
  const { monthly, first, end } = periodRange(period, timeZone);
  const routed = await routedMaterials(db, target.scope, clientId, period, timeZone, routing);
  const selected = selectMaterials(scope, clientId, period, timeZone, [...routing.memberships.values()].flat(), input.rows);
  const described = selected.input.materials.map((row, index) => {
    const start = Temporal.Instant.from(row.start).toZonedDateTimeISO(timeZone).toPlainDate();
    const last = Temporal.Instant.from(row.end).subtract({ nanoseconds: 1 }).toZonedDateTimeISO(timeZone).toPlainDate();
    const days = [start.toString()];
    for (let day = start; Temporal.PlainDate.compare(day, last) < 0;) days.push((day = day.add({ days: 1 })).toString());
    return { record: selected.records[index], projectId: row.projectId, text: clip(redact(plain(row.text), "（パス）"), 4000), days };
  });
  const daily = new Map((monthly ? await usableReports(db, target, period, routing, months, input.versions) : []).map(report => [report.period, report]));
  const chosen = [...daily.values()].map(({ period: date, version, revision }) => ({ date, version, revision }));
  const versions = input.versions ?? chosen;

  const used = routed.used.filter(row => !daily.has(row.day));
  const entries = described.filter(row => !daily.has(row.days[0]));
  const sources: ReportSources = { materials: used.length, entries: entries.length, reports: daily.size, omitted: 0,
    workspaces: [...new Set(used.map(row => row.workspace))].sort(), unused: routed.unused };
  const own = new RouteSet(), fromReports = new RouteSet(), lineage = new RouteSet();
  const materials: Basis["materials"] = [], inherited: Basis["inherited"] = [], records: Basis["records"] = [];
  const readReports: UsedReport[] = [];
  /** A report brings along everything it was made from, and everything that had shaped its words. */
  function readReport({ period, version, revision, basis }: SavedReport & { basis: Basis }, use: UsedReport["use"]) {
    readReports.push({ period, version, revision, use });
    fromReports.merge(basis.own);
    (period.length === 7 ? fromReports : lineage).merge(basis.reports);
    lineage.merge(basis.lineage);
  }

  const seconds = clientSeconds(input.work, clientId, first.toString(), end.toString(), timeZone, routing.memberships);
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
    for (const [, id, days] of saved.own.materials) for (const day of days) active(id, day);
    for (const [id, days] of saved.own.work) for (const day of days) active(id, day);
  }
  // The prompt names every project with its time, so each of them has to stay with the client.
  for (const [id, days] of activity) own.work(id, ...days.keys());
  const projects = [...activity].map(([id, days]) => ({ id, name: projectName(id), seconds: [...days.values()].reduce((sum, value) => sum + value, 0),
    days: [...days].map(([date, value]) => ({ date, seconds: value })).sort((a, b) => a.date < b.date ? -1 : 1) }))
    .sort((a, b) => b.seconds - a.seconds || (a.id < b.id ? -1 : 1));
  // Numbered by ID, so that registering more time does not renumber the texts already written.
  const order = reports.finish && projects.map(project => project.id).sort();
  const label = (id: string) => order ? `P${order.indexOf(id) + 1} ${projectName(id)}` : projectName(id);

  async function write(step: string, prompt: string, final: boolean, maxOutput: number): Promise<Plan & { kind: "text" }> {
    const routes = [own, fromReports].map(set => set.routes());
    const workspaces = new Set(routes.flatMap(set => set.materials.map(([workspace]) => workspace)));
    const projects = new Set(routes.flatMap(set => [...set.materials.map(([, id]) => id), ...set.work.map(([id]) => id)]));
    const basis: Basis = { format: 2, owner: { issuer: scope.issuer, subject: scope.subject, connectionId: scope.connectionId, organizationId: scope.organizationId,
      userId: scope.userId, memberId: scope.memberId }, materials, inherited, records, own: routes[0], reports: routes[1], lineage: lineage.routes(), used: readReports,
      assignments: Object.fromEntries([...workspaces].map(workspace => [workspace, routing.assignments.get(workspace)?.version ?? 0])),
      projects: Object.fromEntries([...projects].map(id => [id, routing.projectVersions.get(id) ?? 0])), setting: input.setting,
      months: [...new Set([period, ...readReports.map(report => report.period)].map(value => value.slice(0, 7)))].sort() };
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
    for (const row of shown) if (ids.has(row.id)) {
      materials.push([row.id, row.workspace, row.projectId, row.day]);
      own.material(row.workspace, row.projectId, row.day);
    }
    for (const note of notes) {
      records.push([note.record, note.projectId, note.days]);
      own.work(note.projectId, ...note.days);
    }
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
        readReport(report, "material");
        inherited.push(...report.basis.materials, ...report.basis.inherited);
        days.push(`【${day} の日報】\n${report.body}`);
        continue;
      }
      let gathered = await gather(day);
      if (typeof gathered !== "string") return gathered;
      if (!gathered) continue;
      gathered = await summary(day, `${day} の記録`, gathered);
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
    .filter((report): report is SavedReport & { basis: Basis } => report.approved && reusable(report.basis, clientId, routing, report.period, months))
    .reverse().slice(0, monthly ? 1 : 3);
  for (const report of approved) readReport(report, "sample");
  const samples = approved.map(report => clip(report.body, limits.sample));
  const context: ReportPromptContext = { clientId, clientName, period, kind: monthly ? "monthly" : "daily", projects, samples,
    reports: [...daily.values()].map(({ period: date, body, approved }) => ({ date, body, approved })),
    instructions: generalInstructions(monthly ? "monthly" : "daily", !!order) };
  const prompt = await reportPrompt(context, text, sources.omitted, reports.prompt, order);
  return { ...await write(period, prompt, true, monthly ? limits.monthlyOutput : limits.dailyOutput), ...(order && { finish: { order, versions: chosen,
    context: { ...context, reports: context.reports.map(report => ({ ...report, body: "" })) } } }) };
}

/** What bullets were made from. */
export function bulletBasis(owner: ExtensionScope, period: string, setting: number, timeZone: string, routing: Routing,
  { input: { materials }, records }: Pick<ReturnType<typeof selectMaterials>, "input" | "records">): Basis {
  const own = new RouteSet();
  const rows = materials.map((row, index): Basis["records"][number] => {
    const last = Temporal.Instant.from(row.end).subtract({ nanoseconds: 1 }).toZonedDateTimeISO(timeZone).toPlainDate();
    const days: string[] = [];
    for (let day = Temporal.Instant.from(row.start).toZonedDateTimeISO(timeZone).toPlainDate();
      Temporal.PlainDate.compare(day, last) <= 0; day = day.add({ days: 1 })) days.push(day.toString());
    own.work(row.projectId, ...days);
    return [records[index], row.projectId, days];
  });
  const { issuer, subject, connectionId, organizationId, userId, memberId } = owner;
  return { format: 2, owner: { issuer, subject, connectionId, organizationId, userId, memberId }, materials: [], inherited: [], records: rows,
    own: own.routes(), reports: { materials: [], work: [] }, lineage: { materials: [], work: [] }, used: [], assignments: {},
    projects: Object.fromEntries(rows.map(([, id]) => [id, routing.projectVersions.get(id) ?? 0])), setting, months: [period.slice(0, 7)] };
}
