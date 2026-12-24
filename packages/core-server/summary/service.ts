import { Temporal } from "@js-temporal/polyfill";
import { forecastMonth } from "@project-management/domain/forecast";
import { findUnregisteredTime } from "@project-management/domain/candidates";
import { evaluateMonthlyContract, type MonthlyTotals } from "@project-management/domain/contracts";
import {
  billableTimeByDay, candidateTimeByDay, summaryCalendar, summaryRange,
  type TimeContext, type TimeEntry,
} from "@project-management/domain/time";
import { clientOnDate, indexMemberships, type ProjectMembership } from "../projects/membership.ts";
import { candidateReport } from "../sync/candidates.ts";
import type { ScopedActivity } from "../sync/activity.ts";
import type { createMonthlyContractStore } from "../contracts/index.ts";

interface Records {
  entries: readonly TimeEntry[];
  projects: readonly ProjectMembership[];
  archivedProjectIds?: ReadonlySet<string>;
  unavailableClientIds?: readonly string[];
}

type DeviceActivity =
  | ScopedActivity
  | { status: "available"; intervals: readonly { start: string; end: string }[] }
  | { status: "unconnected" | "unavailable" };

export interface SummarySources {
  context: TimeContext;
  clients: readonly { id: string; name: string }[];
  readRecords(dataset: "summary" | "contracts"): Promise<Records>;
  readDeviceActivity(range?: ReturnType<typeof summaryRange>): Promise<DeviceActivity>;
  readForecast?(clientId: string, month: string): Promise<MonthlyTotals["forecast"]>;
}

export type ContractStore = Pick<ReturnType<typeof createMonthlyContractStore>, "read" | "save">;

function attribute(rows: ReturnType<typeof billableTimeByDay>, memberships: readonly ProjectMembership[]) {
  const byProject = indexMemberships(memberships);
  return rows.map(row => ({ ...row,
    clientId: row.projectId === null ? null : clientOnDate(byProject.get(row.projectId), row.date),
  }));
}

type Breakdown = ReturnType<typeof attribute>;

function actual(rows: Breakdown | null) {
  return rows === null ? { status: "unavailable", seconds: null, breakdown: null } as const :
    { status: "available", seconds: rows.reduce((sum, row) => sum + row.seconds, 0), breakdown: rows } as const;
}

async function periodReader(sources: SummarySources, range: ReturnType<typeof summaryRange>, includeCandidates = false) {
  const { context } = sources;
  const [records, device] = await Promise.all([
    sources.readRecords("summary").catch(() => null),
    sources.readDeviceActivity(range).catch(() => ({ status: "unavailable" } as const)),
  ]);
  // A partial retrieval cannot establish the total or exclude all registered activity.
  const complete = records && !records.unavailableClientIds?.length;
  const rows = complete ? attribute(billableTimeByDay(context, records.entries, range), records.projects) : null;
  const details = includeCandidates && complete && "devices" in device
    ? candidateReport(context, device, records.entries) : null;
  const candidateDays = !details && complete && device.status === "available"
    ? candidateTimeByDay(context, findUnregisteredTime(context, device.intervals, records.entries).intervals, range) : null;

  function period(bounds: ReturnType<typeof summaryCalendar>["today"], key?: keyof ReturnType<typeof summaryCalendar>) {
    const inPeriod = ({ date }: { date: string }) => date >= bounds.startDate && date < bounds.endDateExclusive;
    const seconds = details && key ? details.periods[key].seconds
      : candidateDays?.filter(inPeriod).reduce((sum, row) => sum + row.seconds, 0) ?? null;
    const candidates = seconds === null
      ? { status: device.status === "unconnected" ? "unconnected" : "unavailable", seconds: null } as const
      : { status: "available", seconds } as const;
    return { ...bounds, actual: actual(rows?.filter(inPeriod) ?? null), candidates };
  }
  return { period, details };
}

export async function summaryForPeriod(sources: SummarySources, bounds: ReturnType<typeof summaryCalendar>["today"]) {
  const { period } = await periodReader(sources, bounds);
  return period(bounds);
}

export async function timeSummary(sources: SummarySources, includeCandidates = false) {
  const { context } = sources;
  const calendar = summaryCalendar(context);
  const { period, details } = await periodReader(sources, summaryRange(calendar), includeCandidates);
  return { context, periods: { today: period(calendar.today, "today"), week: period(calendar.week, "week"),
    month: period(calendar.month, "month") }, ...(includeCandidates && { candidateReport: details }) };
}

// A complete read covers the interval from the first observed record. Earlier empty days
// have no evidence of coverage. Only the last two completed weeks can affect the trend.
function currentMonthWork(context: TimeContext, records: Records, today: string, month: string) {
  const day = Temporal.PlainDate.from(today);
  const earliest = records.entries.reduce((first, entry) => {
    if (entry.memberId !== context.memberId) return first;
    const start = Temporal.Instant.from(entry.start);
    return Temporal.Instant.compare(start, first) < 0 ? start : first;
  }, Temporal.Instant.from(context.asOf));
  const observed = earliest.toZonedDateTimeISO(context.timeZone).toPlainDate().toString();
  const windowStart = day.subtract({ days: 14 }).toString();
  const historyFrom = observed > windowStart ? observed : windowStart;
  const monthStart = month + "-01";
  const range = { startDate: historyFrom < monthStart ? historyFrom : monthStart,
    endDateExclusive: day.add({ days: 1 }).toString() };
  const breakdown = attribute(billableTimeByDay(context, records.entries, range), records.projects);
  const projects = records.projects.filter(p => !records.archivedProjectIds?.has(p.id));
  const result = forecastMonth({ month, today, historyFrom, projects, breakdown, absentDates: [],
    unavailableClientIds: records.unavailableClientIds });
  return { rows: breakdown.filter(row => row.date >= monthStart),
    forecasts: new Map(result.clients.map(row => [row.clientId, row.forecast])) };
}

export async function monthlyContracts(sources: SummarySources, store: ContractStore, month: string) {
  const { context } = sources;
  const today = summaryCalendar(context).today.startDate;
  const currentMonth = today.slice(0, 7);
  const records = await sources.readRecords("contracts").catch(() => null);
  const trend = month === currentMonth && records && !sources.readForecast ? currentMonthWork(context, records, today, month) : null;
  const rows = trend?.rows ?? (records && attribute(billableTimeByDay(context, records.entries, { month }), records.projects));
  const clients = await Promise.all(sources.clients.map(async ({ id: clientId, name: clientName }) => {
    const key = { clientId, month };
    const contract = await store.read(context, key) ?? { ...key, minimumSeconds: null, maximumSeconds: null, version: 0 };
    const work = actual(records?.unavailableClientIds?.includes(clientId) ? null : rows?.filter(r => r.clientId === clientId) ?? null);
    let forecast: MonthlyTotals["forecast"];
    if (work.status === "unavailable") forecast = { status: "unavailable", seconds: null };
    else if (month < currentMonth) forecast = { status: "pastMonth", seconds: null };
    else if (sources.readForecast) forecast = await sources.readForecast(clientId, month).catch(() => ({ status: "unavailable", seconds: null } as const));
    else forecast = trend?.forecasts.get(clientId) ?? { status: "preparing", seconds: null };
    return {
      clientName, contract, actual: work,
      ...evaluateMonthlyContract(contract, { ...key, actualSeconds: work.seconds, forecast }),
    };
  }));
  return { context, month, clients };
}
