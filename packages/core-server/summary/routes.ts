import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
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

type Sources = SummarySources & { editIdentity?: readonly string[]; checkAccess?: () => void };

function editScope(source: Sources, month: string) {
  const { connectionId, organizationId, memberId } = source.context;
  return createHash("sha256").update(JSON.stringify([connectionId, organizationId, memberId, month,
    ...(source.editIdentity ?? [])])).digest("hex");
}

export function summaryRoutes(source: Sources | ((c: Context) => Promise<Sources>), store?: ContractStore) {
  const sources = (c: Context) => typeof source === "function" ? source(c) : source;
  const app = new Hono();
  // A source or storage error may contain transport details. Keep them off the wire and out of logs.
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.body(null, 503));
  function selectedClients(c: Context, current: Sources) {
    const ids = c.req.queries("clientId");
    if (!ids) return undefined;
    if (!ids.every(id => current.clients.some(client => client.id === id))) throw new HTTPException(400);
    return new Set(ids);
  }
  app.get("/time-summary", async c => {
    const current = await sources(c);
    const result = await timeSummary(current, c.req.query("include") === "candidates", selectedClients(c, current));
    current.checkAccess?.();
    return c.json(result);
  });
  app.get("/monthly-contracts", async c => {
    const months = c.req.queries("month");
    if (months?.length !== 1 || !isContractMonth(months[0])) return c.json({ code: "invalidInput" }, 400);
    if (!store) return c.body(null, 503);
    const current = await sources(c);
    // The owner may see everything. A selection only shortens the answer, so its forecast equals the full one.
    const selected = selectedClients(c, current);
    // What a connected app limited to these clients receives. The owner previews it before sharing.
    const limited = c.req.query("basis") === "selectedClients" ? selected : undefined;
    if (c.req.query("basis") !== undefined && !limited) return c.json({ code: "invalidInput" }, 400);
    const { unattributed, ...month } = await monthlyContracts(current, store, months[0], limited);
    const result = selected ? { ...month, clients: month.clients.filter(client => selected.has(client.contract.clientId)) }
      : { ...month, unattributed };
    current.checkAccess?.();
    c.header("Cache-Control", "no-store");
    c.header("Contract-Edit-Scope", editScope(current, months[0]));
    return c.json(result);
  });
  app.put("/monthly-contracts", async c => {
    if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return c.json({ code: "invalidInput" }, 400);
    }
    const input: unknown = await c.req.json().catch(() => null);
    if (!isUpdate(input)) return c.json({ code: "invalidInput" }, 400);
    if (!store) return c.body(null, 503);
    const precondition = c.req.header("Contract-Edit-Scope");
    if (!precondition) return c.json({ code: "versionConflict" }, 409);
    const current = await sources(c);
    if (precondition !== editScope(current, input.month)) return c.json({ code: "versionConflict" }, 409);
    if (!current.clients.some(client => client.id === input.clientId)) return c.json({ code: "invalidInput" }, 400);
    try {
      current.checkAccess?.();
      return c.json(await store.save(current.context, input, current.checkAccess));
    } catch (error) {
      if (!(error instanceof ContractStoreError)) throw error;
      return c.json({ code: error.code }, error.code === "versionConflict" ? 409 : 400);
    }
  });
  return app;
}
