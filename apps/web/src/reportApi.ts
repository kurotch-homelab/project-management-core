import { VersionConflict, type Contract, type MonthlyWork, type WorkSource } from "@project-management/core-web/work";

export interface ReportScope {
  organizationId: string;
  connectionId: string;
  memberId: string;
}

export class HttpError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

export async function request<T>(path: string, init?: RequestInit) {
  const response = await fetch(path, {
    ...init, mode: "same-origin", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (init?.method === "PUT" && response.status === 409) throw new VersionConflict();
  if (!response.ok) throw new HttpError(response.status);
  return { data: await response.json() as T, headers: response.headers };
}

export const httpSource = {
  async readMonth(month: string) {
    const { data, headers } = await request<MonthlyWork & { context: ReportScope }>(`/v1/monthly-contracts?month=${encodeURIComponent(month)}`);
    const editScope = headers.get("Contract-Edit-Scope");
    if (!editScope || !/^[0-9a-f]{64}$/.test(editScope) || data.month !== month
      || data.clients.some(client => client.contract.month !== month)) throw new Error("Invalid monthly contract response");
    return { ...data, clients: data.clients.map(client => ({ ...client, editScope })) };
  },
  async saveContract(change: Contract, editScope?: string) {
    if (!editScope) throw new VersionConflict();
    const { data } = await request<Contract>("/v1/monthly-contracts", {
      method: "PUT", headers: { "Content-Type": "application/json", "Contract-Edit-Scope": editScope },
      body: JSON.stringify(change),
    });
    return data;
  },
  projectName: (id: string | null) => id ?? "案件未割当",
} satisfies WorkSource;
