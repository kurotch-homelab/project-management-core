export interface CandidateInterval {
  start: string;
  end: string;
  seconds: number;
  /** Empty for samples without a workspace. */
  workspaces: string[];
  projectId: string | null;
  /** Time shared out between workspaces which were active together. */
  allocated: boolean;
  /** May still grow, so it cannot be registered yet. */
  open: boolean;
}
export interface CandidateReport {
  context: { asOf: string; timeZone: string; memberId: string; organizationId: string; connectionId: string };
  status: "available" | "unconnected";
  devices: { number: number; name: string | null; platform: "windows" | "macos" | null; registeredAt: string | null; latestCapture: string | null; lagSeconds: number | null }[];
  periods: Record<"today" | "week" | "month", { startDate: string; endDateExclusive: string; seconds: number | null; intervals: CandidateInterval[] }>;
}
