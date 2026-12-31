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
  weight: bigint;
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

// The rows arrive in stable ID order. Largest remainders assign the last whole
// seconds, even for weights whose product with the budget exceeds Number precision.
function allocate(budget: bigint, projects: Project[]) {
  const totalWeight = projects.reduce((sum, project) => sum + project.weight, 0n);
  if (totalWeight === 0n) {
    for (const project of projects) project.remaining = null;
    return;
  }
  let left = budget;
  const shares = projects.map(project => {
    const product = budget * project.weight;
    const share = product / totalWeight;
    left -= share;
    return { project, share, remainder: product % totalWeight };
  });
  shares.sort((a, b) => a.remainder === b.remainder ? 0 : a.remainder > b.remainder ? -1 : 1);
  for (const { project, share } of shares) {
    const extra = left > 0n ? 1n : 0n;
    if (project.remaining !== null) project.remaining += share + extra;
    left -= extra;
  }
}

function balance(rows: readonly Project[], available: boolean, pastMonth: boolean): Balance {
  if (!available) return { actualSeconds: null, forecast: { status: "unavailable", seconds: null } };
  const actual = rows.reduce((sum, row) => sum + row.actual, 0n);
  const actualSeconds = seconds(actual);
  if (pastMonth) return { actualSeconds, forecast: { status: "pastMonth", seconds: null } };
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
      row = { clientId, projectId, periods: [], actual: 0n, weight: 0n, remaining: 0n,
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
  for (const row of input.breakdown ?? []) {
    if (unavailableClients.has(row.clientId)) continue;
    const day = calendarDay(row.date);
    if (!Number.isSafeInteger(row.seconds) || row.seconds < 0) throw new RangeError("Invalid billable seconds");
    if (day > today) throw new RangeError("Actuals cannot be in the future");
    const amount = BigInt(row.seconds);
    if (day >= monthStart && day < monthEnd) projectFor(row.clientId, row.projectId).actual += amount;
    if (row.projectId === null || day < sampleStart) continue;
    const project = row.clientId === null ? current.get(row.projectId) : byId.get(JSON.stringify([row.clientId, row.projectId]));
    if (!project || (row.clientId === null && !project.periods.some(p => day < p.start && p.start <= today && today < p.end))) continue;
    if (day === today) project.todayActual += amount;
    else {
      project.observed[bucket(day)] += amount;
      project.weight += amount;
    }
  }

  const projects = [...byId.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
  // Pool days with identical eligible projects before apportioning. This also
  // keeps equal shares fair when several individual days each have few seconds.
  const pools = new Map<string, { projects: Project[]; budget: bigint }>();
  // Carry fractional seconds forward so the eligible days round once in total.
  let carry = divisor / 2n;
  if (input.breakdown !== null) {
    for (let day = today; day < monthEnd; day++) {
      if (absent.has(day)) continue;
      const active = projects.filter(row => row.periods.some(p => p.start <= day && day < p.end));
      if (active.length === 0) continue;
      // Both the daily pace and the split use shared history. A partial retrieval
      // cannot establish the remainder for any project eligible on this day.
      if (!complete || divisor === 0n) {
        for (const project of active) project.remaining = null;
        continue;
      }
      const expected = active.reduce((sum, p) => sum + p.observed[bucket(day)] -
        (day === today ? p.todayActual * divisor : 0n), 0n);
      if (expected <= 0n) continue;
      carry += expected;
      const budget = carry / divisor;
      carry %= divisor;
      if (budget === 0n) continue;
      const key = JSON.stringify(active.map(row => [row.clientId, row.projectId]));
      const pool = pools.get(key) ?? { projects: active, budget: 0n };
      pool.budget += budget;
      pools.set(key, pool);
    }
  }
  for (const pool of pools.values()) allocate(pool.budget, pool.projects);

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
    projects: projects.map(row => ({
      clientId: row.clientId, projectId: row.projectId, ...clientBalance(row.clientId, [row]),
    })),
  };
}
