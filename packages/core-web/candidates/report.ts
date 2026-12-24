export interface CandidateInterval { start: string; end: string; seconds: number }
export interface CandidateReport {
  context: { asOf: string; timeZone: string; memberId: string; organizationId: string; connectionId: string };
  status: "available" | "unconnected";
  devices: { number: number; latestCapture: string | null; lagSeconds: number | null }[];
  periods: Record<"today" | "week" | "month", { startDate: string; endDateExclusive: string; seconds: number | null; intervals: CandidateInterval[] }>;
}
