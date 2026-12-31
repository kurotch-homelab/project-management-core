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
  projectForecasts?: readonly { projectId: string; status: "available" | "preparing" | "unavailable"; seconds: number | null }[];
  forecastSample?: { method: "weekday" | "completedDays"; from: string; through: string };
  contract: Contract;
  actual: { status: "available"; seconds: number; breakdown: WorkRow[] }
    | { status: "unavailable"; seconds: null; breakdown: null };
};

export interface MonthlyWork {
  month: string;
  clients: ClientWork[];
}

export interface Unconfirmed {
  /** Projects without a confirmed client for at least part of the month. */
  projects: number;
  /** Their billable time, or null when only the project list is known. */
  seconds: number | null;
  /** Billable time recorded without any project. */
  withoutProjectSeconds: number;
}

export interface WorkSource {
  readMonth(month: string): Promise<MonthlyWork>;
  saveContract(change: Contract, editScope?: string): Promise<Contract>;
  /** Owner data must be cleared when a fresh read fails. */
  owner?: boolean;
  clientName?(id: string | null): string;
  projectName(id: string | null): string;
  /** Billable time that the client rows of the month leave out, or null when there is none to report. */
  unconfirmed?(month: string): Unconfirmed | null;
}

export class VersionConflict extends Error {}
