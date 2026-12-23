import summary from "../../../spec/v1/examples/summary/response.json";
import { clients, projects, candidates } from "../../../spec/v1/examples/summary/input.json";
import contracts from "../../../spec/v1/examples/contracts/response.json";

export { contracts, summary };
export const periods = { today: "今日", week: "今週", month: "今月" } as const;
export type Period = keyof typeof periods;
export type Client = typeof contracts.clients[number];
export type Candidate = typeof candidates[number];
export type Breakdown = typeof summary.periods.month.actual.breakdown;

export function clientName(id: string | null) {
  return clients.find((client) => client.id === id)?.name ?? "取引先未割当";
}

export function projectName(id: string | null) {
  return projects.find((project) => project.id === id)?.name ?? "案件未割当";
}

export function duration(seconds: number) {
  if (seconds === 0) return "0h";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = seconds % 60;
  return [hours && `${hours}h`, minutes && `${minutes}分`, remainder && `${remainder}秒`].filter(Boolean).join("");
}

// The public example uses Japan time for both its timestamps and its period boundaries.
export function candidatesIn(period: Period) {
  const { startDate, endDateExclusive } = summary.periods[period];
  return candidates.filter(({ start }) => start >= startDate && start < endDateExclusive)
    .sort((a, b) => b.start.localeCompare(a.start));
}

export function timeRange(candidate: Candidate) {
  return `${candidate.start.slice(11, 16)}–${candidate.end.slice(11, 16)}`;
}
