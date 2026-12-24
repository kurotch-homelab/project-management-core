import summary from "../../../spec/v1/examples/summary/response.json";
import { clients, projects, candidates } from "../../../spec/v1/examples/summary/input.json";
import type { ClientWork } from "../work/contracts";

export { summary };
export const periods = { today: "今日", week: "今週", month: "今月" } as const;
export type Period = keyof typeof periods;
export type Client = ClientWork;
export type Candidate = typeof candidates[number];
export type Breakdown = NonNullable<ClientWork["actual"]["breakdown"]>;

export function clientName(id: string | null) {
  return clients.find((client) => client.id === id)?.name ?? id ?? "所属履歴不明";
}

export function projectName(id: string | null) {
  return projects.find((project) => project.id === id)?.name ?? id ?? "案件未割当";
}

export { duration } from "../src/duration";

// The public example uses Japan time for both its timestamps and its period boundaries.
export function candidatesIn(period: Period) {
  const { startDate, endDateExclusive } = summary.periods[period];
  return candidates.filter(({ start }) => start >= startDate && start < endDateExclusive)
    .sort((a, b) => b.start.localeCompare(a.start));
}

export function timeRange(candidate: Candidate) {
  return `${candidate.start.slice(11, 16)}–${candidate.end.slice(11, 16)}`;
}
