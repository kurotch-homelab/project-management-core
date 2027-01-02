import { Temporal } from "@js-temporal/polyfill";
import { forecastMonth } from "@project-management/domain/forecast";
import { findCandidates, type DeviceActivity as Observations } from "@project-management/domain/candidates";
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
  | ({ status: "available" } & Observations)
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

function selectedRows(rows: Breakdown, clientIds?: ReadonlySet<string>) {
  return clientIds ? rows.filter(row => row.clientId !== null && clientIds.has(row.clientId)) : rows;
}

async function periodReader(sources: SummarySources, range: ReturnType<typeof summaryRange>, includeCandidates = false, clientIds?: ReadonlySet<string>) {
  const { context } = sources;
  const [records, device] = await Promise.all([
    sources.readRecords("summary").catch(() => null),
    sources.readDeviceActivity(range).catch(() => ({ status: "unavailable" } as const)),
  ]);
  // A partial retrieval cannot establish the total or exclude all registered activity.
  const complete = records && !records.unavailableClientIds?.some(id => !clientIds || clientIds.has(id));
  const rows = complete ? selectedRows(attribute(billableTimeByDay(context, records.entries, range), records.projects), clientIds) : null;
  const details = !clientIds && includeCandidates && complete && "devices" in device
    ? candidateReport(context, device, records.entries) : null;
  const candidateDays = !clientIds && !details && complete && device.status === "available"
    ? candidateTimeByDay(context, findCandidates(context, device, records.entries), range) : null;

  // Personal device intervals have no client membership, even for an empty timeline.
  const unknownStatus = device.status === "unconnected" ? "unconnected"
    : !complete || device.status === "unavailable" ? "unavailable" : "unattributed";
  function period(bounds: ReturnType<typeof summaryCalendar>["today"], key?: keyof ReturnType<typeof summaryCalendar>) {
    const inPeriod = ({ date }: { date: string }) => date >= bounds.startDate && date < bounds.endDateExclusive;
    const seconds = details && key ? details.periods[key].seconds
      : candidateDays?.filter(inPeriod).reduce((sum, row) => sum + row.seconds, 0) ?? null;
    const candidates = seconds === null
      ? { status: unknownStatus, seconds: null } as const
      : { status: "available", seconds } as const;
    return { ...bounds, actual: actual(rows?.filter(inPeriod) ?? null), candidates };
  }
  return { period, details };
}

export async function summaryForPeriod(sources: SummarySources, bounds: ReturnType<typeof summaryCalendar>["today"]) {
  const { period } = await periodReader(sources, bounds);
  return period(bounds);
}

export async function timeSummary(sources: SummarySources, includeCandidates = false, clientIds?: ReadonlySet<string>) {
  const { context } = sources;
  const calendar = summaryCalendar(context);
  const { period, details } = await periodReader(sources, summaryRange(calendar), includeCandidates, clientIds);
  return { context, periods: { today: period(calendar.today, "today"), week: period(calendar.week, "week"),
    month: period(calendar.month, "month") }, ...(!clientIds && includeCandidates && { candidateReport: details }) };
}

function earliestObservedDate(context: TimeContext, records: Records, today: string, clientIds?: ReadonlySet<string>) {
  const localDate = (instant: Temporal.Instant) => instant.toZonedDateTimeISO(context.timeZone).toPlainDate().toString();
  if (!clientIds) {
    const first = records.entries.reduce((earliest, entry) => {
      if (entry.memberId !== context.memberId) return earliest;
      const start = Temporal.Instant.from(entry.start);
      return Temporal.Instant.compare(start, earliest) < 0 ? start : earliest;
    }, Temporal.Instant.from(context.asOf));
    return localDate(first);
  }
  const memberships = indexMemberships(records.projects);
  let observed = today;
  for (const entry of records.entries) {
    if (entry.memberId !== context.memberId) continue;
    const from = localDate(Temporal.Instant.from(entry.start));
    if (from >= observed) continue;
    const periods = entry.projectId && memberships.get(entry.projectId);
    if (!periods) continue;
    const until = Temporal.Instant.from(entry.end ?? context.asOf);
    const through = localDate(until.subtract({ nanoseconds: 1 }));
    // Attribution can change while an entry is running. Inspect the first day and
    // each membership boundary, including the end of a conflicting membership.
    const dates = [from, ...periods.flatMap(p => p.untilExclusive ? [p.from, p.untilExclusive] : [p.from])];
    for (const date of dates) {
      if (date < from || date > through || date >= observed) continue;
      const clientId = clientOnDate(periods, date);
      if (clientId && clientIds.has(clientId)) observed = date;
    }
  }
  return observed;
}

// A complete read covers the interval from the first observed record. Earlier empty days
// have no evidence of coverage. Only the last two completed weeks can affect the trend.
function currentMonthWork(context: TimeContext, records: Records, today: string, month: string, clientIds?: ReadonlySet<string>) {
  const day = Temporal.PlainDate.from(today);
  const observed = earliestObservedDate(context, records, today, clientIds);
  const windowStart = day.subtract({ days: 14 }).toString();
  const historyFrom = observed > windowStart ? observed : windowStart;
  const monthStart = month + "-01";
  const range = { startDate: historyFrom < monthStart ? historyFrom : monthStart,
    endDateExclusive: day.add({ days: 1 }).toString() };
  // A grant covers only work attributed to a permitted client on the entry date.
  // Even an aggregate derived from earlier unassigned work could disclose hidden activity.
  const breakdown = selectedRows(attribute(billableTimeByDay(context, records.entries, range), records.projects), clientIds);
  const projects = records.projects.filter(p => !records.archivedProjectIds?.has(p.id) && (!clientIds || clientIds.has(p.clientId)));
  const result = forecastMonth({ month, today, historyFrom, projects, breakdown, absentDates: [],
    unavailableClientIds: records.unavailableClientIds?.filter(id => !clientIds || clientIds.has(id)) });
  const projectForecasts = new Map<string, { projectId: string; forecast: MonthlyTotals["forecast"]; historyDays?: number }[]>();
  for (const row of result.projects) {
    if (row.clientId === null || row.projectId === null) continue;
    const list = projectForecasts.get(row.clientId) ?? [];
    list.push(row as typeof row & { projectId: string });
    projectForecasts.set(row.clientId, list);
  }
  const nextMonth = day.with({ day: 1 }).add({ months: 1 }).toString();
  const eligibleClients = new Set(projects.filter(p => p.from < nextMonth && (!p.untilExclusive || p.untilExclusive > today)).map(p => p.clientId));
  return { rows: breakdown.filter(row => row.date >= monthStart), sample: result.sample, eligibleClients,
    forecasts: new Map(result.clients.map(row => [row.clientId, row.forecast])), projectForecasts };
}

/** Billable time of the month that no client row contains. A partial retrieval cannot establish it. */
function unattributedTime(rows: Breakdown | null, records: Records | null, listed: ReadonlySet<string>) {
  if (!rows || records?.unavailableClientIds?.length) {
    return { status: "unavailable", projects: null, projectSeconds: null, withoutProjectSeconds: null } as const;
  }
  const left = rows.filter(row => row.seconds > 0 && (row.clientId === null || !listed.has(row.clientId)));
  const inProjects = left.filter(row => row.projectId !== null);
  const sum = (part: Breakdown) => part.reduce((total, row) => total + row.seconds, 0);
  const projectSeconds = sum(inProjects);
  return { status: "available", projects: new Set(inProjects.map(row => row.projectId)).size,
    projectSeconds, withoutProjectSeconds: sum(left) - projectSeconds } as const;
}

export async function monthlyContracts(sources: SummarySources, store: ContractStore, month: string, clientIds?: ReadonlySet<string>) {
  const { context } = sources;
  const today = summaryCalendar(context).today.startDate;
  const currentMonth = today.slice(0, 7);
  const records = await sources.readRecords("contracts").catch(() => null);
  const trend = month === currentMonth && records && !sources.readForecast ? currentMonthWork(context, records, today, month, clientIds) : null;
  const rows = trend?.rows ?? (records && attribute(billableTimeByDay(context, records.entries, { month }), records.projects));
  const clients = await Promise.all(sources.clients.filter(client => !clientIds || clientIds.has(client.id)).map(async ({ id: clientId, name: clientName }) => {
    const key = { clientId, month };
    const contract = await store.read(context, key) ?? { ...key, minimumSeconds: null, maximumSeconds: null, version: 0 };
    const work = actual(records?.unavailableClientIds?.includes(clientId) ? null : rows?.filter(r => r.clientId === clientId) ?? null);
    let forecast: MonthlyTotals["forecast"];
    if (work.status === "unavailable") forecast = { status: "unavailable", seconds: null };
    else if (month < currentMonth) forecast = { status: "pastMonth", seconds: null };
    else if (sources.readForecast) forecast = await sources.readForecast(clientId, month).catch(() => ({ status: "unavailable", seconds: null } as const));
    else forecast = trend?.forecasts.get(clientId) ?? { status: "preparing", seconds: null };
    // Per-project forecasts come from the same weekday estimates as the client total. Only a
    // current-month trend has them; other months and failed reads omit the field.
    const projects = trend && work.status === "available" ? trend.projectForecasts.get(clientId) ?? [] : undefined;
    if (forecast.status === "preparing" && projects?.length && records?.unavailableClientIds?.some(id => !clientIds || clientIds.has(id))) {
      forecast = { status: "unavailable", seconds: null };
    }
    return {
      clientName, contract, actual: work,
      ...evaluateMonthlyContract(contract, { ...key, actualSeconds: work.seconds, forecast }),
      ...(projects && { projectForecasts: projects.map(({ projectId, forecast: f, historyDays }) => ({ projectId, ...f, ...(historyDays !== undefined && { historyDays }) })) }),
      ...(trend?.sample && trend.eligibleClients.has(clientId) && forecast.status === "available" && { forecastSample: trend.sample }),
    };
  }));
  // A read of selected clients does not tell about the others.
  return { context, month, clients,
    ...(!clientIds && { unattributed: unattributedTime(rows, records, new Set(sources.clients.map(client => client.id))) }) };
}
