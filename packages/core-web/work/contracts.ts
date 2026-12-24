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
  contract: Contract;
  actual: { status: "available"; seconds: number; breakdown: WorkRow[] }
    | { status: "unavailable"; seconds: null; breakdown: null };
};

export interface MonthlyWork {
  month: string;
  clients: ClientWork[];
}

export interface WorkSource {
  readMonth(month: string): Promise<MonthlyWork>;
  saveContract(change: Contract, editScope?: string): Promise<Contract>;
  /** Owner data must be cleared when a fresh read fails. */
  owner?: boolean;
  clientName?(id: string | null): string;
  projectName(id: string | null): string;
}

export class VersionConflict extends Error {}
