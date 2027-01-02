import type { MonthlyTotals } from "../contracts/index.js";

interface Membership {
  id: string;
  clientId: string;
  from: string;
  untilExclusive: string | null;
}

interface Breakdown {
  date: string;
  clientId: string | null;
  projectId: string | null;
  seconds: number;
}

export interface ForecastInput {
  month: string;
  /** Calendar dates in the same local time zone as the billable breakdown. */
  today: string;
  /** Start of continuous trend coverage. A covered day with no rows has zero work. */
  historyFrom: string;
  projects: readonly Membership[];
  absentDates: readonly string[];
  /**
   * Confirmed billable rows for the whole target month to date and the trend window.
   * Rows are already scoped to the member, split by local day and attributed by
   * membership on that day. Null means the source could not supply actuals.
   */
  breakdown: readonly Breakdown[] | null;
  /** Clients whose retrieval failed. Their rows are ignored, including trend history. */
  unavailableClientIds?: readonly string[];
}

type Forecast = MonthlyTotals["forecast"];
type Balance = { actualSeconds: number | null; forecast: Forecast };

interface Project {
  clientId: string | null;
  projectId: string | null;
  periods: { start: number; end: number }[];
  actual: bigint;
  excludedHistory: boolean;
  observed: bigint[];
  todayActual: bigint;
  remaining: bigint | null;
}

const dayMilliseconds = 86_400_000;

function calendarDay(date: string): number {
  const ms = Date.parse(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new RangeError("Expected a valid local calendar date");
  }
  return ms / dayMilliseconds;
}

function seconds(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Seconds exceed safe integer range");
  return Number(value);
}

// Round the sum of the exact month-end remainders once. Give the leftover seconds
// to the largest fractions, breaking ties by the stable client/project order.
function roundEstimates(projects: Project[], divisor: bigint) {
  const fractions: { project: Project; fraction: bigint }[] = [];
  let sum = 0n;
  for (const project of projects) {
    if (project.remaining === null) continue;
    const fraction = project.remaining % divisor;
    project.remaining /= divisor;
    if (fraction > 0n) fractions.push({ project, fraction });
    sum += fraction;
  }
  const extra = Number((sum + divisor / 2n) / divisor);
  fractions.sort((a, b) => Number(b.fraction - a.fraction));
  for (const { project } of fractions.slice(0, extra)) project.remaining! += 1n;
}

function balance(rows: readonly Project[], available: boolean, pastMonth: boolean): Balance {
  if (!available) return { actualSeconds: null, forecast: { status: "unavailable", seconds: null } };
  const actual = rows.reduce((sum, row) => sum + row.actual, 0n);
  const actualSeconds = seconds(actual);
  if (pastMonth) return { actualSeconds, forecast: { status: "pastMonth", seconds: null } };
  if (rows.some(row => row.excludedHistory)) {
    return { actualSeconds, forecast: { status: "preparing", seconds: null, reason: "membershipHistory" } };
  }
  let estimate = actual;
  for (const row of rows) {
    if (row.remaining === null) return { actualSeconds, forecast: { status: "preparing", seconds: null } };
    estimate += row.remaining;
  }
  return { actualSeconds, forecast: { status: "available", seconds: seconds(estimate) } };
}

export function forecastMonth(input: ForecastInput) {
  const today = calendarDay(input.today);
  const monthStart = calendarDay(input.month + "-01");
  const nextMonth = new Date(monthStart * dayMilliseconds);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const monthEnd = nextMonth.getTime() / dayMilliseconds;
  const pastMonth = monthEnd <= today;
  const historyFrom = calendarDay(input.historyFrom);
  if (monthStart > today || historyFrom > today) throw new RangeError("Expected dates through today");

  // Two completed observations of each weekday. Until then use completed
  // calendar days in the current month; today's partial day is never a sample.
  const weekdays = today - historyFrom >= 14;
  const sampleStart = weekdays ? today - 14 : Math.max(monthStart, historyFrom);
  const divisor = BigInt(weekdays ? 2 : today - sampleStart);
  // Epoch-day modulo seven groups equal local weekdays, including before 1970.
  const bucket = (day: number) => weekdays ? (day % 7 + 7) % 7 : 0;
  const absent = new Set(input.absentDates.map(calendarDay));
  const unavailableClients = new Set<string | null>(input.unavailableClientIds);
  const complete = input.breakdown !== null && unavailableClients.size === 0;
  const byId = new Map<string, Project>();
  function projectFor(clientId: string | null, projectId: string | null) {
    const key = JSON.stringify([clientId, projectId]);
    let row = byId.get(key);
    if (!row) {
      row = { clientId, projectId, periods: [], actual: 0n, excludedHistory: false, remaining: 0n,
        observed: Array<bigint>(weekdays ? 7 : 1).fill(0n), todayActual: 0n };
      byId.set(key, row);
    }
    return row;
  }

  for (const project of input.projects) {
    const start = calendarDay(project.from);
    const end = project.untilExclusive === null ? Infinity : calendarDay(project.untilExclusive);
    if (end <= start) throw new RangeError("Membership end must follow start");
    if (start < monthEnd && end > monthStart) {
      projectFor(project.clientId, project.id).periods.push({ start, end });
    }
  }

  // Only a unique current membership can inherit this project's earlier unassigned pace.
  const current = new Map<string, Project | null>();
  for (const project of byId.values()) {
    if (project.projectId !== null && project.periods.some(p => p.start <= today && today < p.end)) {
      current.set(project.projectId, current.has(project.projectId) ? null : project);
    }
  }
  const sampledProjects = new Set<string>();
  const unassignedFrom = new Map<string, number>();
  for (const row of input.breakdown ?? []) {
    if (unavailableClients.has(row.clientId)) continue;
    const day = calendarDay(row.date);
    if (!Number.isSafeInteger(row.seconds) || row.seconds < 0) throw new RangeError("Invalid billable seconds");
    if (day > today) throw new RangeError("Actuals cannot be in the future");
    const amount = BigInt(row.seconds);
    if (day >= monthStart && day < monthEnd) projectFor(row.clientId, row.projectId).actual += amount;
    if (row.projectId === null || day < sampleStart) continue;
    if (day < today && amount > 0n) sampledProjects.add(row.projectId);
    if (row.clientId === null && amount > 0n) unassignedFrom.set(row.projectId, Math.min(day, unassignedFrom.get(row.projectId) ?? day));
    const project = row.clientId === null ? current.get(row.projectId) : byId.get(JSON.stringify([row.clientId, row.projectId]));
    if (!project || (row.clientId === null && !project.periods.some(p => day < p.start && p.start <= today && today < p.end))) continue;
    if (day === today) project.todayActual += amount;
    else {
      project.observed[bucket(day)] += amount;
    }
  }

  // Days of the window that can tell about the pace of a project at this client. Those of another client cannot, and
  // unassigned ones only from the first recorded work, because before it the project may not have existed.
  const sampleDays = today - sampleStart;
  function historyDays({ clientId, projectId, periods }: Project) {
    const all = input.projects.filter(row => row.id === projectId).map(row => ({ clientId: row.clientId, start: calendarDay(row.from),
      end: row.untilExclusive === null ? Infinity : calendarDay(row.untilExclusive) }));
    const first = unassignedFrom.get(projectId!) ?? Infinity;
    const inherits = periods.find(p => p.start <= today && today < p.end)?.start ?? -Infinity;
    let days = 0;
    for (let day = sampleStart; day < today; day++) {
      const holders = all.filter(p => p.start <= day && day < p.end);
      const own = holders.length === 1 && holders[0].clientId === clientId;
      if (own || (holders.length !== 1 && day >= first && day < inherits)) days++;
    }
    return days;
  }
  const shortHistory = new Map<Project, number>();

  const projects = [...byId.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
  for (const project of projects) {
    const excluded = project.projectId !== null && sampledProjects.has(project.projectId) &&
      project.observed.every(value => value === 0n);
    for (let day = today; day < monthEnd; day++) {
      if (absent.has(day) || !project.periods.some(p => p.start <= day && day < p.end)) continue;
      if (complete && divisor > 0n && !shortHistory.has(project) && project.projectId !== null) shortHistory.set(project, historyDays(project));
      if (!complete || divisor === 0n || excluded) {
        project.excludedHistory = complete && excluded;
        project.remaining = null;
        break;
      }
      const expected = project.observed[bucket(day)] - (day === today ? project.todayActual * divisor : 0n);
      if (expected > 0n) project.remaining! += expected;
    }
  }
  if (divisor > 0n) roundEstimates(projects, divisor);

  const clientBalance = (id: string | null, rows: Project[]) =>
    balance(rows, input.breakdown !== null && !unavailableClients.has(id), pastMonth);
  const byClient = new Map<string | null, Project[]>();
  for (const row of projects) {
    const group = byClient.get(row.clientId) ?? [];
    group.push(row);
    byClient.set(row.clientId, group);
  }
  // A failed client is still part of the result even if it has no memberships or rows.
  for (const clientId of [...unavailableClients].sort()) {
    if (!byClient.has(clientId)) byClient.set(clientId, []);
  }
  return {
    month: input.month,
    sample: divisor > 0n && !pastMonth ? {
      method: weekdays ? "weekday" as const : "completedDays" as const,
      from: new Date(sampleStart * dayMilliseconds).toISOString().slice(0, 10),
      through: new Date((today - 1) * dayMilliseconds).toISOString().slice(0, 10),
    } : null,
    ...balance(projects, complete, pastMonth),
    clients: [...byClient].map(([clientId, rows]) => ({
      clientId, month: input.month, ...clientBalance(clientId, rows),
    })),
    projects: projects.map(row => {
      const result = clientBalance(row.clientId, [row]), days = shortHistory.get(row);
      return { clientId: row.clientId, projectId: row.projectId, ...result,
        // The pace of a project that came to the client within the window is taken from fewer days than it is divided by.
        ...(days !== undefined && days < sampleDays && result.forecast.status === "available" && { historyDays: days }) };
    }),
  };
}
