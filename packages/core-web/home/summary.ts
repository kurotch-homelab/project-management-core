import type { WorkRow } from "../work/contracts";

export const periods = { today: "今日", week: "今週", month: "今月" } as const;
export type Period = keyof typeof periods;

export interface PeriodSummary {
  startDate: string;
  baselineSeconds: number;
  actual: { seconds: number | null; breakdown: WorkRow[] | null };
  candidates: { status: string; seconds: number | null };
}

export interface HomeSummary {
  context: { timeZone: string; asOf: string };
  periods: Record<Period, PeriodSummary>;
}
