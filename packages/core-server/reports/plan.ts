import { Temporal } from "@js-temporal/polyfill";
import type { Pool, PoolClient } from "pg";
import type { ExtensionScope } from "../extensions/registry.ts";
import { selectMaterials, type ReportConfiguration } from "./materials.ts";
import { divide, plainBody, type SplitReport } from "./parts.ts";
import type { ReportTarget } from "./postgres.ts";
import { generalInstructions, limits, promptDigest, reportPrompt, summaryPrompt, type ReportPromptContext } from "./prompts.ts";
import { clip, plain } from "./redact.ts";
import type { Entries, EntryData } from "./entries.ts";
import { hoursOf, registeredTime } from "./time.ts";
import { routeMaterials, type MaterialRow, type RoutedMaterial, type Unused } from "./routing.ts";
import type { FinishContext, ReportVersion } from "./sections.ts";
import { basisOf, DaySets, deletedMaterials, holds, routed, type Basis, type RevisionTime, type Routing } from "./standing.ts";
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
  unused: Omit<Unused, "days">[];
}

/** As kept with a job. The days decide later whether a name may still be shown. */
export interface KeptSources extends Omit<ReportSources, "workspaces" | "unused"> {
  places: [string, string[]][];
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
  /** Rows of the trusted material source and completed billable intervals, read just now, and what they say about each entry. */
  data: EntryData;
  entries: Entries;
  /** Checks the whole basis once more. Called before the extension sees anything. */
  confirm(basis: Basis): Promise<void>;
}

export type Plan = { kind: "empty"; sources: KeptSources } | {
  kind: "text"; final: boolean; step: string; prompt: string; digest: string; maxOutput: number; basis: Basis; sources: KeptSources;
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

/** For reading: each text as the owner wrote it. One that the extension cannot read is left out, because its words cannot be told from its signs. */
export function readableReports(rows: readonly SavedReport[], split: SplitReport | undefined): SavedReport[] {
  return rows.flatMap(row => {
    const division = divide(split, row.body);
    return division.kind === "unreadable" ? [] : [{ ...row, body: plainBody(row.body, division) }];
  });
}

/** One text per period, as it is saved: the newest approved one, else the newest. */
async function savedReports(db: PoolClient, target: ReportTarget, periods: string, values: unknown[]): Promise<SavedReport[]> {
  const { rows } = await db.query<{ period: string; version: number; revision: number; body: string; approved: boolean; basis: unknown; time: RevisionTime | null }>(`
    SELECT o.period, o.version, coalesce(r.revision, 1) AS revision, coalesce(r.body, o.body) AS body, r.approved_at IS NOT NULL AS approved, j.basis, r.time
    FROM public.report_originals o
    JOIN public.report_jobs j ON (j.scope,j.client_id,j.extension_id,j.id) = (o.scope,o.client_id,o.extension_id,o.job_id)
    LEFT JOIN public.report_revisions r ON (r.scope,r.client_id,r.extension_id,r.period,r.original_version)
      = (o.scope,o.client_id,o.extension_id,o.period,o.version)
    WHERE o.scope=$1 AND o.client_id=$2 AND o.extension_id=$3 AND o.period IN (${periods})
    ORDER BY o.period, (r.approved_at IS NOT NULL) DESC, o.version DESC, r.revision DESC NULLS LAST`, [...params(target), ...values]);
  const byPeriod = new Map<string, SavedReport>();
  for (const row of rows) if (!byPeriod.has(row.period)) byPeriod.set(row.period, { ...row, basis: basisOf(row.basis, row.time) });
  return [...byPeriod.values()];
}

/** Exactly these versions, as they are saved. The first revision is the original, also while it has no row of its own. */
export async function reportVersions(db: Pool | PoolClient, target: ReportTarget, versions: readonly ReportVersion[]): Promise<SavedReport[]> {
  const { rows } = await db.query<SavedReport & { time: RevisionTime | null }>(`
    SELECT o.period, o.version, pin.revision, coalesce(r.body, o.body) AS body, r.approved_at IS NOT NULL AS approved, j.basis, r.time
    FROM unnest($4::text[], $5::integer[], $6::integer[]) AS pin(period, version, revision)
    JOIN public.report_originals o USING (period, version)
    JOIN public.report_jobs j ON (j.scope,j.client_id,j.extension_id,j.id) = (o.scope,o.client_id,o.extension_id,o.job_id)
    LEFT JOIN public.report_revisions r ON (r.scope,r.client_id,r.extension_id,r.period,r.original_version,r.revision)
      = (o.scope,o.client_id,o.extension_id,o.period,o.version,pin.revision)
    WHERE o.scope=$1 AND o.client_id=$2 AND o.extension_id=$3 AND (r.revision IS NOT NULL OR pin.revision=1) ORDER BY o.period`,
  [...params(target), versions.map(row => row.date), versions.map(row => row.version), versions.map(row => row.revision)]);
  return rows.map(row => ({ ...row, basis: basisOf(row.basis, row.time) }));
}

/**
 * Daily reports of a month that can stand in for its materials. If the owner deleted materials of one, its text may
 * repeat what was to disappear, so it is only read if the owner has approved that text.
 */
export async function usableReports(db: PoolClient, target: ReportTarget, month: string, routing: Routing, months: readonly string[], entries: Entries,
  split: SplitReport | undefined, versions?: readonly ReportVersion[] | null) {
  const saved = readableReports(versions ? await reportVersions(db, target, versions) : await savedReports(db, target, `SELECT period FROM public.report_originals WHERE ${jobKey}
    AND length(period)=10 AND left(period,7)=$4`, [month]), split)
    .filter((report): report is SavedReport & { basis: Basis } => months.includes(report.period.slice(0, 7)) && holds(report.basis, target.clientId, routing, months, entries));
  const deleted = await deletedMaterials(db, target.scope, saved.filter(report => !report.approved).flatMap(report => report.basis.materials));
  return saved.filter(report => report.approved || !report.basis.materials.some(([id]) => deleted.has(id)));
}

/** Daily reports the owner's choices still give to the client. Their time entries are only looked at when they are read. */
export async function routedReports(db: PoolClient, target: ReportTarget, month: string, routing: Routing, months: readonly string[]) {
  const saved = await savedReports(db, target, `SELECT period FROM public.report_originals WHERE ${jobKey} AND length(period)=10 AND left(period,7)=$4`, [month]);
  return saved.filter(report => routed(report.basis, target.clientId, routing, months));
}

/**
 * The next text to write, decided from the current assignments each time. Texts already written are found by their
 * exact prompt, so a changed assignment makes only the affected ones again.
 */
export async function planNext(db: PoolClient, input: PlanInput): Promise<Plan> {
  const { target, scope, clientName, projectName, timeZone, reports, routing, months, data } = input;
  const { clientId, period } = target;
  const { monthly, first, end } = periodRange(period, timeZone);
  const sorted = await routedMaterials(db, target.scope, clientId, period, timeZone, routing);
  const selected = selectMaterials(scope, clientId, period, timeZone, [...routing.memberships.values()].flat(), data.rows);
  const described = selected.materials.map((row, index) => ({ record: selected.records[index], projectId: row.projectId,
    text: clip(plain(row.text), 4000), days: selected.records[index][2] }));
  const daily = new Map((monthly ? await usableReports(db, target, period, routing, months, input.entries, reports.split, input.versions) : []).map(report => [report.period, report]));
  const chosen = [...daily.values()].map(({ period: date, version, revision }) => ({ date, version, revision }));
  const versions = input.versions ?? chosen;

  const used = sorted.used.filter(row => !daily.has(row.day));
  const entries = described.filter(row => !daily.has(row.days[0]));
  const sources: KeptSources = { materials: used.length, entries: entries.length, reports: daily.size, omitted: 0,
    places: [], unused: sorted.unused };
  const shownAt = new DaySets();
  for (const row of used) shownAt.add([row.workspace], [row.day]);
  sources.places = shownAt.entries().map(([[workspace], days]): [string, string[]] => [workspace, days]).sort(([a], [b]) => a < b ? -1 : 1);
  const places = new DaySets(), named = new DaySets();
  const materials: Basis["materials"] = [], inherited: Basis["inherited"] = [], read: Basis["reports"] = [];
  const records = new Map<string, Basis["records"][number]>();

  const active = [...used.map(row => [row.projectId, row.day] as const), ...entries.flatMap(row => row.days.map(day => [row.projectId, day] as const)),
    ...[...daily.values()].flatMap(({ basis: saved }) => saved.work.flatMap(([id, days]) => days.map(day => [id, day] as const)))];
  const time = registeredTime(data.work, clientId, { first: first.toString(), end: end.toString() }, timeZone, routing, active, projectName);
  const { projects } = time;
  // The prompt names every project with its time, so each of them, and each entry that was counted, has to stay as it is.
  for (const { id, days } of projects) named.add([id], days.map(day => day.date));
  for (const record of time.records) records.set(record[0], record);
  // Numbered by ID, so that registering more time does not renumber the texts already written.
  const order = reports.finish && projects.map(project => project.id).sort();
  const label = (id: string) => order ? `P${order.indexOf(id) + 1} ${projectName(id)}` : projectName(id);

  function basisNow(): Basis {
    const { issuer, subject, connectionId, organizationId, userId, memberId } = scope;
    const used = places.entries().map(([[workspace, id], days]): Basis["places"][number] => [workspace, id, days]);
    const work = named.entries().map(([[id], days]): Basis["work"][number] => [id, days]);
    return { format: 3, owner: { issuer, subject, connectionId, organizationId, userId, memberId }, materials, inherited, places: used,
      records: [...records.values()], hours: hoursOf(projects), work, reports: read, months: [...new Set([period, ...read.map(report => report.period)].map(value => value.slice(0, 7)))].sort(),
      assignments: Object.fromEntries(used.map(([workspace]) => [workspace, routing.assignments.get(workspace)?.version ?? 0])),
      projects: Object.fromEntries([...used.map(([, id]) => id), ...work.map(([id]) => id)].map(id => [id, routing.projectVersions.get(id) ?? 0])), setting: input.setting };
  }
  function write(step: string, prompt: string, final: boolean, maxOutput: number): Plan & { kind: "text" } {
    const basis = basisNow();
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
      places.add([row.workspace, row.projectId], [row.day]);
    }
    for (const note of notes) {
      records.set(note.record[0], note.record);
      named.add([note.projectId], note.days);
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
        read.push({ period: day, version: report.version, revision: report.revision });
        inherited.push(...report.basis.materials, ...report.basis.inherited);
        for (const [workspace, id, days] of report.basis.places) places.add([workspace, id], days);
        for (const [id, days] of report.basis.work) named.add([id], days);
        for (const record of report.basis.records) records.set(record[0], record);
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

  const context: ReportPromptContext = { clientId, clientName, period, kind: monthly ? "monthly" : "daily", projects,
    reports: [...daily.values()].map(({ period: date, body, approved }) => ({ date, body, approved })),
    instructions: generalInstructions(monthly ? "monthly" : "daily", !!order) };
  await input.confirm(basisNow());
  const prompt = await reportPrompt(context, text, sources.omitted, reports.prompt, order);
  return { ...write(period, prompt, true, monthly ? limits.monthlyOutput : limits.dailyOutput), ...(order && { finish: { order, versions: chosen,
    context: { ...context, reports: context.reports.map(report => ({ ...report, body: "" })) } } }) };
}

/** What an extension or the core makes bullets from, and the record of it. */
export function bulletInput(owner: ExtensionScope, target: ReportTarget, setting: number, timeZone: string, routing: Routing, data: EntryData, projectName: (id: string) => string) {
  const { clientId, period } = target;
  const { first, end } = periodRange(period, timeZone);
  const { materials, records, excluded } = selectMaterials(owner, clientId, period, timeZone, [...routing.memberships.values()].flat(), data.rows);
  const time = registeredTime(data.work, clientId, { first: first.toString(), end: end.toString() }, timeZone, routing,
    records.flatMap(([, id, days]) => days.map(day => [id, day] as const)), projectName);
  const named = new DaySets();
  for (const { id, days } of time.projects) named.add([id], days.map(day => day.date));
  for (const [, id, days] of records) named.add([id], days);
  const { issuer, subject, connectionId, organizationId, userId, memberId } = owner;
  const basis: Basis = { format: 3, owner: { issuer, subject, connectionId, organizationId, userId, memberId }, materials: [], inherited: [], places: [],
    records: [...records, ...time.records], hours: hoursOf(time.projects), work: named.entries().map(([[id], days]) => [id, days]), reports: [], months: [period.slice(0, 7)],
    assignments: {}, projects: Object.fromEntries(time.projects.map(({ id }) => [id, routing.projectVersions.get(id) ?? 0])), setting };
  return { input: { clientId, period, materials, projects: time.projects }, excluded, basis };
}

/** The registered time of a period as it is now, with the days a saved basis had named. */
export function timeNow(target: ReportTarget, basis: Basis, timeZone: string, routing: Routing, data: EntryData, projectName: (id: string) => string) {
  const { first, end } = periodRange(target.period, timeZone);
  return registeredTime(data.work, target.clientId, { first: first.toString(), end: end.toString() }, timeZone, routing,
    basis.work.flatMap(([id, days]) => days.map(day => [id, day] as const)), projectName);
}
