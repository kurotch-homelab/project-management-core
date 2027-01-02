import type { operations } from "./api";
import type { CandidateReport as CandidateView } from "./candidate-view";

type CandidateReport = operations["getOwnerCandidates"]["responses"][200]["content"]["application/json"];
export function candidateView(report: CandidateReport): CandidateView { return report; }
export function candidateSeconds(report: CandidateReport, period: "today" | "week" | "month"): number | null {
  return report.periods[period].seconds;
}
export function deviceLag(device: CandidateReport["devices"][number]): number | null {
  return device.lagSeconds;
}

type Summary = operations["getTimeSummary"]["responses"][200]["content"]["application/json"];
export function summaryCandidates(summary: Summary): CandidateView | null | undefined { return summary.candidateReport; }
type Monthly = operations["getMonthlyContracts"]["responses"][200]["content"]["application/json"];
type Query = operations["getMonthlyContracts"]["parameters"]["query"];
type Update = operations["putMonthlyContract"]["requestBody"]["content"]["application/json"];
type Saved = operations["putMonthlyContract"]["responses"][200]["content"]["application/json"];

export function utilization(summary: Summary): number | null {
  const { actual, baselineSeconds } = summary.periods.week;
  return actual.status === "available" ? actual.seconds / baselineSeconds : null;
}

type DailyRow = NonNullable<Summary["periods"]["month"]["actual"]["breakdown"]>[number];
export function projectLabel(row: DailyRow): string {
  if (row.projectId === null) return "案件未割当";
  if (row.clientId === null) return row.projectId + "（所属履歴不明）";
  return row.projectId;
}

export function readForecast(client: Monthly["clients"][number]): number | null {
  return client.forecast.seconds;
}
export function preparingReason(client: Monthly["clients"][number]): "membershipHistory" | undefined {
  return client.forecast.status === "preparing" ? client.forecast.reason : undefined;
}
export function sampleMethod(client: Monthly["clients"][number]): "weekday" | "completedDays" | undefined {
  return client.forecastSample?.method;
}
export function missingFromClients(monthly: Monthly): number | null {
  const time = monthly.unattributed;
  return time?.status === "available" ? time.projectSeconds + time.withoutProjectSeconds : null;
}
export function pastBillableDates(dir: Directory): string[] | undefined {
  return dir.unconfirmedMonths?.flatMap(row => row.firstDates);
}

export const query: Query = { month: "2025-12" };
export const update: Update = { clientId: "b", month: query.month, minimumSeconds: null, maximumSeconds: 72000, version: 1 };
type ReadHeaders = operations["getMonthlyContracts"]["responses"][200]["headers"];
type WriteHeaders = operations["putMonthlyContract"]["parameters"]["header"];
export function editHeaders(read: ReadHeaders): WriteHeaders {
  return { "Contract-Edit-Scope": read["Contract-Edit-Scope"] };
}
// @ts-expect-error The editor must retain its original scope.
export const missingScope: WriteHeaders = {};
export function newVersion(saved: Saved): number {
  return saved.version;
}

// @ts-expect-error An update must carry the version it read.
export const missingVersion: Update = { clientId: "b", month: "2025-12", minimumSeconds: null, maximumSeconds: 0 };
// @ts-expect-error An unavailable measurement must use null.
export const missingActual: Summary["periods"]["week"]["actual"] = { status: "unavailable", seconds: 0, breakdown: [] };

type Settings = operations["getConnectionSettings"]["responses"][200]["content"]["application/json"];
type Selection = operations["putConnectionSettings"]["requestBody"]["content"]["application/json"];
export function selectFirst(settings: Settings): Selection {
  return { organizationId: settings.organizations[0] ?? null };
}

type ExtensionView = operations["getClientExtensions"]["responses"][200]["content"]["application/json"];
export function screenGrantWarning(item: ExtensionView["extensions"][number]): true | undefined {
  return item.screenGrantsUnavailable;
}
type Toggle = operations["putClientExtension"]["requestBody"]["content"]["application/json"];
export function toggle(item: ExtensionView["extensions"][number]): Toggle {
  return { enabled: !item.enabled, version: item.version };
}

type ExtensionWriteHeaders = operations["putClientExtension"]["parameters"]["header"];
// @ts-expect-error Saving requires the view that supplied the version.
export const missingExtensionView: ExtensionWriteHeaders = {};
type InvocationHeaders = operations["invokeClientExtension"]["parameters"]["header"];
export function openHeaders(view: string, item: ExtensionView["extensions"][number]): InvocationHeaders {
  return { "Extension-View-Scope": view, "Extension-Setting-Version": item.version };
}
type ExtensionRun = operations["invokeClientExtension"]["responses"][200]["content"]["application/json"];
type ExtensionJob = operations["startClientExtensionJob"]["responses"][200]["content"]["application/json"];
export function resultText(run: ExtensionRun | ExtensionJob): string | null { return run.text; }

type ReportRequest = operations["createReportDraft"]["requestBody"]["content"]["application/json"];
type Receipt = operations["createReportDraft"]["responses"][202]["content"]["application/json"];
type ReportJobs = operations["getReportDrafts"]["responses"][200]["content"]["application/json"]["jobs"];
export function originalFor(jobs: ReportJobs, receipt: Receipt, request: ReportRequest): string | null {
  const job = jobs.find(row => row.id === receipt.id && row.id === request.id);
  return job?.state === "completed" ? job.original.body : null;
}

type Review = operations["getReportReview"]["responses"][200]["content"]["application/json"];
type ChangeReport = operations["changeReportReview"]["requestBody"]["content"]["application/json"];
export function approveLatest(review: Review): ChangeReport {
  return { action: "approve", revision: review.revisions[review.revisions.length - 1].revision };
}
type Standing = operations["getReportStanding"]["responses"][200]["content"]["application/json"];
export function needsAnotherLook({ routing, time, deleted }: Standing): boolean {
  return routing === "changed" || time === "changed" || time === "unavailable" || deleted > 0;
}
type Download = operations["downloadReportMarkdown"];
export function markdownFilename(response: Download["responses"][200]["headers"]): string {
  return response["Content-Disposition"];
}

type Directory = operations["getProjectDirectory"]["responses"][200]["content"]["application/json"];
type Change = operations["confirmProjectChange"]["requestBody"]["content"]["application/json"];
export function endMembership({ scope, projects }: Directory, from: string): Change {
  const project = projects[0];
  return { scope, projectId: project.id, clientId: null, version: project.version, from };
}

type RegistrationReview = operations["reviewRegistration"]["responses"][200]["content"]["application/json"];
export const reconciliationState: RegistrationReview["state"] = "needsReview";
type Confirm = operations["confirmRegistration"]["requestBody"]["content"]["application/json"];
export function confirmSelection(target: Omit<Confirm, "confirmation">, option: RegistrationReview["options"][number]): Confirm {
  return { ...target, confirmation: option.confirmation };
}

type Mail = operations["getMailPreferences"]["responses"][200]["content"]["application/json"];
type MailWrite = operations["putMailPreference"];
export function toggleMail(mail: Mail, kind: MailWrite["parameters"]["path"]["kind"]): MailWrite["requestBody"]["content"]["application/json"] {
  return { enabled: !mail[kind] };
}
