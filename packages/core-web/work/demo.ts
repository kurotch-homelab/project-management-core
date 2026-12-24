import december from "../../../spec/v1/examples/contracts/response.json" with { type: "json" };
import states from "../../../spec/v1/examples/contracts/states.json" with { type: "json" };
import input from "../../../spec/v1/examples/contracts/input.json" with { type: "json" };
import { evaluateMonthlyContract, type MonthlyTotals } from "@project-management/domain/contracts";
import { VersionConflict, type ClientWork, type Contract, type WorkSource } from "./contracts.ts";

export const demoMonth = december.month;

// November's public input has one hour for A and no work or contract for B.
const previousMonth = "2025-11";
const november = input.clients.map(({ id, name }) => ({
  clientName: name,
  contract: input.contracts.find((item) => item.month === previousMonth && item.clientId === id)
    ?? { clientId: id, month: previousMonth, minimumSeconds: null, maximumSeconds: null, version: 0 },
  actual: id === "a"
    ? { seconds: 3600, breakdown: [{ date: "2025-11-30", clientId: id, projectId: "dev", seconds: 3600 }] }
    : { seconds: 0, breakdown: [] },
  forecast: { status: "pastMonth", seconds: null },
}));

type StorageAccess = Pick<Storage, "getItem" | "setItem">;
type Exclusive = (key: string, update: () => Contract) => Promise<Contract>;

function validLimit(value: unknown) {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function validContract(contract: Contract) {
  return Number.isSafeInteger(contract.version) && contract.version >= 0
    && validLimit(contract.minimumSeconds) && validLimit(contract.maximumSeconds)
    && (contract.minimumSeconds === null || contract.maximumSeconds === null
      || contract.minimumSeconds <= contract.maximumSeconds);
}

export function demoWorkSource(
  stateExample = false,
  storage: () => StorageAccess = () => window.localStorage,
  exclusive: Exclusive = (key, update) => navigator.locks.request(key, update),
): WorkSource {
  function fixtures(month: string) {
    if (month === demoMonth) return (stateExample ? states : december).clients;
    return month === previousMonth ? november : [];
  }

  function storageKey({ clientId, month }: Contract) {
    const prefix = stateExample ? "work-demo:states:v1" : "work-demo:v1";
    return `${prefix}:${month}:${clientId}`;
  }

  function current(initial: Contract): Contract {
    const json = storage().getItem(storageKey(initial));
    if (json === null) return initial;
    const value: Contract = JSON.parse(json);
    if (!value || value.clientId !== initial.clientId || value.month !== initial.month
        || !validContract(value) || value.version <= initial.version) throw new Error("Invalid saved contract");
    return value;
  }

  return {
    projectName: (id) => input.projects.find((item) => item.id === id)?.name ?? id ?? "案件未割当",
    async readMonth(month) {
      const clients: ClientWork[] = fixtures(month).map((row) => {
        const contract = current(row.contract);
        const actual: ClientWork["actual"] = row.actual.seconds === null || row.actual.breakdown === null
          ? { status: "unavailable", seconds: null, breakdown: null }
          : { status: "available", seconds: row.actual.seconds, breakdown: row.actual.breakdown };
        let forecast: MonthlyTotals["forecast"];
        if (row.forecast.seconds !== null) forecast = { status: "available", seconds: row.forecast.seconds };
        else if (row.forecast.status === "pastMonth") forecast = { status: "pastMonth", seconds: null };
        else if (row.forecast.status === "preparing") forecast = { status: "preparing", seconds: null };
        else forecast = { status: "unavailable", seconds: null };
        return {
          clientName: row.clientName, contract, actual,
          ...evaluateMonthlyContract(contract, { ...contract, actualSeconds: actual.seconds, forecast }),
        };
      });
      return { month, clients };
    },
    async saveContract(change) {
      const row = fixtures(change.month).find(({ contract }) => contract.clientId === change.clientId);
      if (!row || !validContract(change) || change.version === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("Invalid contract update");
      }
      const key = storageKey(change);
      // All tabs compare and advance the same client/month version under the same lock.
      return exclusive(key, () => {
        if (current(row.contract).version !== change.version) throw new VersionConflict();
        const saved = { ...change, version: change.version + 1 };
        storage().setItem(key, JSON.stringify(saved));
        return saved;
      });
    },
  };
}
