import type { evaluateMonthlyContract, MonthlyContract } from "@project-management/domain/contracts";

export interface Contract extends MonthlyContract {
  version: number;
}

export interface WorkRow {
  date: string;
  projectId: string | null;
  clientId: string | null;
  seconds: number;
}

export type ClientWork = ReturnType<typeof evaluateMonthlyContract> & {
  clientName: string;
  editScope?: string;
  projectForecasts?: readonly { projectId: string; status: "available" | "preparing" | "unavailable"; seconds: number | null;
    /** Days with usable history, if fewer than the sample has. */ historyDays?: number }[];
  forecastSample?: { method: "weekday" | "completedDays"; from: string; through: string };
  contract: Contract;
  actual: { status: "available"; seconds: number; breakdown: WorkRow[] }
    | { status: "unavailable"; seconds: null; breakdown: null };
};

export interface MonthlyWork {
  month: string;
  clients: ClientWork[];
  /** Billable time that no client row contains. The browser demo has no such time and leaves this out. */
  unattributed?: Unattributed;
}

export type Unattributed =
  | { status: "available"; projects: number; projectSeconds: number; withoutProjectSeconds: number }
  | { status: "unavailable"; projects: null; projectSeconds: null; withoutProjectSeconds: null };

export interface WorkSource {
  readMonth(month: string): Promise<MonthlyWork>;
  saveContract(change: Contract, editScope?: string): Promise<Contract>;
  /** Owner data must be cleared when a fresh read fails. */
  owner?: boolean;
  clientName?(id: string | null): string;
  projectName(id: string | null): string;
  /** How many projects have billable time in the month before their first confirmed period. */
  projectsBeforeFirstPeriod?(month: string): Promise<number>;
}

export class VersionConflict extends Error {}
