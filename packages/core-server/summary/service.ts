import { findUnregisteredTime } from "@project-management/domain/candidates";
import { evaluateMonthlyContract, type MonthlyTotals } from "@project-management/domain/contracts";
import {
  billableTimeByDay, candidateTimeByDay, summaryCalendar, summaryRange,
  type TimeContext, type TimeEntry,
} from "@project-management/domain/time";
import type { createMonthlyContractStore } from "../contracts/index.ts";

interface ProjectMembership {
  id: string;
  clientId: string;
  from: string;
  untilExclusive: string | null;
}

interface Records {
  entries: readonly TimeEntry[];
  projects: readonly ProjectMembership[];
  unavailableClientIds?: readonly string[];
}

type DeviceActivity =
  | { status: "available"; intervals: readonly { start: string; end: string }[] }
  | { status: "unconnected" | "unavailable" };

export interface SummarySources {
  context: TimeContext;
  clients: readonly { id: string; name: string }[];
  readRecords(dataset: "summary" | "contracts"): Promise<Records>;
  readDeviceActivity(): Promise<DeviceActivity>;
  readForecast(clientId: string, month: string): Promise<MonthlyTotals["forecast"]>;
}

export type ContractStore = Pick<ReturnType<typeof createMonthlyContractStore>, "read" | "save">;

function clientOnDate(projectId: string | null, date: string, memberships: readonly ProjectMembership[]) {
  let clientId: string | null = null;
  for (const membership of memberships) {
    if (membership.id !== projectId || membership.from > date ||
        (membership.untilExclusive !== null && date >= membership.untilExclusive)) continue;
    if (clientId !== null && clientId !== membership.clientId) return null;
    clientId = membership.clientId;
  }
  return clientId;
}

function attribute(rows: ReturnType<typeof billableTimeByDay>, memberships: readonly ProjectMembership[]) {
  return rows.map(row => ({ ...row, clientId: clientOnDate(row.projectId, row.date, memberships) }));
}

type Breakdown = ReturnType<typeof attribute>;

function actual(rows: Breakdown | null) {
  return rows === null ? { status: "unavailable", seconds: null, breakdown: null } as const :
    { status: "available", seconds: rows.reduce((sum, row) => sum + row.seconds, 0), breakdown: rows } as const;
}

export async function timeSummary(sources: SummarySources) {
  const { context } = sources;
  const calendar = summaryCalendar(context);
  const range = summaryRange(calendar);
  const [records, device] = await Promise.all([
    sources.readRecords("summary").catch(() => null),
    sources.readDeviceActivity().catch(() => ({ status: "unavailable" } as const)),
  ]);
  // A partial retrieval cannot establish the total or exclude all registered activity.
  const complete = records && !records.unavailableClientIds?.length;
  const rows = complete ? attribute(billableTimeByDay(context, records.entries, range), records.projects) : null;
  const candidateDays = complete && device.status === "available"
    ? candidateTimeByDay(context, findUnregisteredTime(context, device.intervals, records.entries).intervals, range) : null;

  function period(bounds: typeof calendar.today) {
    const inPeriod = ({ date }: { date: string }) => date >= bounds.startDate && date < bounds.endDateExclusive;
    const candidates = candidateDays === null
      ? { status: device.status === "unconnected" ? "unconnected" : "unavailable", seconds: null } as const
      : { status: "available", seconds: candidateDays.filter(inPeriod).reduce((sum, row) => sum + row.seconds, 0) } as const;
    return { ...bounds, actual: actual(rows?.filter(inPeriod) ?? null), candidates };
  }
  return { context, periods: { today: period(calendar.today), week: period(calendar.week), month: period(calendar.month) } };
}

export async function monthlyContracts(sources: SummarySources, store: ContractStore, month: string) {
  const { context } = sources;
  const currentMonth = summaryCalendar(context).today.startDate.slice(0, 7);
  const records = await sources.readRecords("contracts").catch(() => null);
  const rows = records && attribute(billableTimeByDay(context, records.entries, { month }), records.projects);
  const clients = await Promise.all(sources.clients.map(async ({ id: clientId, name: clientName }) => {
    const key = { clientId, month };
    const contract = await store.read(context, key) ?? { ...key, minimumSeconds: null, maximumSeconds: null, version: 0 };
    const work = actual(records?.unavailableClientIds?.includes(clientId) ? null : rows?.filter(r => r.clientId === clientId) ?? null);
    let forecast: MonthlyTotals["forecast"];
    if (work.status === "unavailable") forecast = { status: "unavailable", seconds: null };
    else if (month < currentMonth) forecast = { status: "pastMonth", seconds: null };
    else forecast = await sources.readForecast(clientId, month).catch(() => ({ status: "unavailable", seconds: null } as const));
    return {
      clientName, contract, actual: work,
      ...evaluateMonthlyContract(contract, { ...key, actualSeconds: work.seconds, forecast }),
    };
  }));
  return { context, month, clients };
}
