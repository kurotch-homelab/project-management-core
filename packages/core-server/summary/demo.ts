import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { createPool } from "../database/index.ts";
import { ContractStoreError, createMonthlyContractStore, type VersionedContract } from "../contracts/index.ts";
import { summaryRoutes } from "./routes.ts";
import type { SummarySources } from "./service.ts";

interface DemoInput extends Awaited<ReturnType<SummarySources["readRecords"]>> {
  context: SummarySources["context"];
  clients: SummarySources["clients"];
  candidates: { start: string; end: string }[];
  contracts: VersionedContract[];
  forecasts: { clientId: string; month: string; seconds: number }[];
}

// These are the two published input files under the repository's spec/v1/examples.
export async function loadDemoInputs(examples: URL) {
  async function read(dataset: string): Promise<DemoInput> {
    return JSON.parse(await readFile(new URL(dataset + "/input.json", examples), "utf8"));
  }
  const [summary, contracts] = await Promise.all([read("summary"), read("contracts")]);
  const contextKeys = ["memberId", "organizationId", "connectionId", "asOf", "timeZone", "weekStartsOn"] as const;
  if (contextKeys.some(key => summary.context[key] !== contracts.context[key])) {
    throw new Error("Both demo inputs must describe the same member, connection and snapshot");
  }
  const sources: SummarySources = {
    context: summary.context,
    clients: contracts.clients,
    async readRecords(dataset) { return dataset === "summary" ? summary : contracts; },
    async readDeviceActivity() { return { status: "available", intervals: summary.candidates }; },
    async readForecast(clientId, month) {
      const match = contracts.forecasts.find(row => row.clientId === clientId && row.month === month);
      return match ? { status: "available", seconds: match.seconds } : { status: "preparing", seconds: null };
    },
  };
  return { sources, contracts: contracts.contracts };
}

export async function createDemoRoutes(examples: URL, socketDirectory: string) {
  if (!isAbsolute(socketDirectory)) throw new Error("Pass the absolute Unix socket directory of the demo database");
  const { sources, contracts } = await loadDemoInputs(examples);
  const store = createMonthlyContractStore(createPool({
    host: socketDirectory, port: 5432, user: "summary_demo", database: "summary_demo", ssl: false,
  }));
  try {
    // Version zero can only insert. Restarts and concurrent starts preserve edits.
    for (const contract of contracts) {
      try {
        await store.save(sources.context, { ...contract, version: 0 });
      } catch (error) {
        if (!(error instanceof ContractStoreError) || error.code !== "versionConflict") throw error;
      }
    }
    return summaryRoutes(sources, store);
  } catch (error) {
    await store.close();
    throw error;
  }
}
