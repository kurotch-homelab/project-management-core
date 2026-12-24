import { Hono } from "hono";
import { ContractStoreError, isContractMonth, type VersionedContract } from "../contracts/index.ts";
import { monthlyContracts, timeSummary, type ContractStore, type SummarySources } from "./service.ts";

export type { ContractStore, SummarySources } from "./service.ts";

const fields = ["month", "clientId", "minimumSeconds", "maximumSeconds", "version"];

// Validate the wire shape here. The store enforces limits, safe integers and versions for every writer.
function isUpdate(value: unknown): value is VersionedContract {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).length === fields.length && fields.every(key => Object.hasOwn(input, key)) &&
    isContractMonth(input.month) && typeof input.clientId === "string" &&
    (input.minimumSeconds === null || typeof input.minimumSeconds === "number") &&
    (input.maximumSeconds === null || typeof input.maximumSeconds === "number") &&
    typeof input.version === "number";
}

export function summaryRoutes(source: SummarySources | (() => Promise<SummarySources>), store?: ContractStore) {
  const sources = () => typeof source === "function" ? source() : source;
  const app = new Hono();
  // A source or storage error may contain transport details. Keep them off the wire and out of logs.
  app.onError((_error, c) => c.body(null, 503));
  app.get("/time-summary", async c => c.json(await timeSummary(await sources())));
  app.get("/monthly-contracts", async c => {
    const months = c.req.queries("month");
    if (months?.length !== 1 || !isContractMonth(months[0])) return c.json({ code: "invalidInput" }, 400);
    if (!store) return c.body(null, 503);
    return c.json(await monthlyContracts(await sources(), store, months[0]));
  });
  app.put("/monthly-contracts", async c => {
    if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return c.json({ code: "invalidInput" }, 400);
    }
    const input: unknown = await c.req.json().catch(() => null);
    if (!isUpdate(input)) return c.json({ code: "invalidInput" }, 400);
    if (!store) return c.body(null, 503);
    const current = await sources();
    if (!current.clients.some(client => client.id === input.clientId)) return c.json({ code: "invalidInput" }, 400);
    try {
      return c.json(await store.save(current.context, input));
    } catch (error) {
      if (!(error instanceof ContractStoreError)) throw error;
      return c.json({ code: error.code }, error.code === "versionConflict" ? 409 : 400);
    }
  });
  return app;
}
