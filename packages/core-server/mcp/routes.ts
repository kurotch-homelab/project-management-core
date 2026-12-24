import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { summaryCalendar } from "@project-management/domain/time";
import { monthlyContracts, timeSummary, type ContractStore, type SummarySources } from "../summary/service.ts";
import { permissions, tag, type AllowedClient, type Change } from "./store.ts";

type Catalog = readonly { id: string; name: string; archived: boolean }[];
type Access = { scope: string; stamp: string; check(): void; clients: Catalog; source: SummarySources };
type Resolve = (c: Context) => Promise<Access>;
type Store = ReturnType<typeof permissions> | null;
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const version = "2025-06-18";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, ...names: string[]) {
  return Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n));
}
function label(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 &&
    value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}
function safeAlias(alias: string, clients: Catalog, secrets: readonly string[]) {
  const normalized = alias.normalize("NFKC").toLowerCase();
  return ![...clients.flatMap(c => [c.name, c.id]), ...secrets].some(s => s && normalized.includes(s.normalize("NFKC").toLowerCase()));
}
function change(value: unknown, clients: Catalog, secrets: readonly string[]): Change {
  if (object(value)) {
    if (keys(value, "enabled") && typeof value.enabled === "boolean") return { enabled: value.enabled };
    if (keys(value, "revoke") && typeof value.revoke === "string" && uuid.test(value.revoke)) return { revoke: value.revoke };
    const id = value.id;
    if ((keys(value, "name", "clients") || (keys(value, "id", "name", "clients") && typeof id === "string" && uuid.test(id))) &&
        label(value.name) && Array.isArray(value.clients) && value.clients.length && value.clients.length <= 100) {
      const selected: AllowedClient[] = [];
      for (const item of value.clients) {
        if (!object(item) || !keys(item, "clientId", "alias") || typeof item.clientId !== "string" ||
            !clients.some(c => !c.archived && c.id === item.clientId) || !label(item.alias) ||
            !safeAlias(item.alias, clients, secrets) || selected.some(c => c.clientId === item.clientId || c.alias === item.alias)) {
          throw new HTTPException(400);
        }
        selected.push({ clientId: item.clientId, alias: item.alias });
      }
      return { ...(typeof id === "string" ? { id } : {}), name: value.name, clients: selected };
    }
  }
  throw new HTTPException(400);
}

function endpoint() {
  const app = new Hono();
  app.onError((error, c) => c.body(null, error instanceof HTTPException ? error.status : 503));
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("*", bodyLimit({ maxSize: 32768, onError: c => c.body(null, 413) }));
  return app;
}
export function permissionRoutes(store: Store, resolve: Resolve, secrets: readonly string[]) {
  const app = endpoint();
  app.get("/", async c => {
    if (!store) throw new HTTPException(503);
    const access = await resolve(c);
    const { enabled, version, connections } = await store.directory(access.scope);
    access.check();
    c.header("ETag", tag(access.scope, access.stamp, version));
    return c.json({ enabled, clients: access.clients.filter(c => !c.archived).map(({ id, name }) => ({ id, name })), connections });
  });
  app.put("/", async c => {
    if (!store) throw new HTTPException(503);
    if (c.req.header("content-type")?.split(";")[0] !== "application/json") throw new HTTPException(415);
    const expected = c.req.header("If-Match");
    if (!expected) throw new HTTPException(409);
    const access = await resolve(c);
    const input = change(await c.req.json().catch(() => null), access.clients, secrets);
    const saved = await store.change(access.scope, access.stamp, expected, input, access.check);
    access.check();
    c.header("ETag", tag(access.scope, access.stamp, saved.version));
    return saved.token ? c.json({ token: saved.token }, 201) : c.body(null, 204);
  });
  return app;
}

const periods = ["today", "week", "month"] as const;
function tools(aliases: string[]) {
  const tool = (name: string, description: string, key: string, values: readonly string[]) => ({
    name, description, annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { [key]: { type: "string", enum: values } }, required: [key], additionalProperties: false },
  });
  return [tool("get_work_summary", "許可された取引先の期間別合計", "period", periods),
    tool("get_client_forecast", "指定した別名の今月の契約と月末見込み", "alias", aliases)];
}

export function mcpRoutes(store: Store, contracts: ContractStore | undefined, resolve: Resolve, origin: string | undefined,
  secrets: readonly string[]) {
  const app = endpoint();
  app.use("*", async (c, next) => {
    if (c.req.header("origin") !== undefined && c.req.header("origin") !== origin) throw new HTTPException(403);
    await next();
  });
  app.get("/", c => { c.header("Allow", "POST"); return c.body(null, 405); });
  app.post("/", async c => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!token) throw new HTTPException(401);
    if (!store || !contracts) throw new HTTPException(503);
    const grant = await store.lookup(token);
    if (!grant) throw new HTTPException(401);
    if (c.req.header("Content-Type")?.split(";")[0] !== "application/json") throw new HTTPException(415);
    const accept = c.req.header("Accept")?.split(",").map(x => x.trim().split(";")[0]);
    if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) throw new HTTPException(406);
    const message: unknown = await c.req.json().catch(() => null);
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") throw new HTTPException(400);
    const protocol = c.req.header("MCP-Protocol-Version");
    if (message.method !== "initialize" && protocol !== version) throw new HTTPException(400);
    const access = await resolve(c);
    if (access.scope !== grant.scope) throw new HTTPException(403);
    const allowed = grant.clients.filter(item => access.clients.some(c => !c.archived && c.id === item.clientId) &&
      safeAlias(item.alias, access.clients, secrets));
    if (!allowed.length || allowed.length !== grant.clients.length) throw new HTTPException(403);
    async function verify() {
      const latest = await store!.lookup(token!);
      if (!latest || latest.scope !== grant.scope || latest.version !== grant.version) throw new HTTPException(403);
      access.check();
    }
    await verify();
    const { id, method, params } = message;
    const rpcError = (code: number, message: string) => c.json({ jsonrpc: "2.0", id, error: { code, message } });
    if (id === undefined && method.startsWith("notifications/")) return c.body(null, 202);
    if (typeof id !== "string" && !Number.isSafeInteger(id)) throw new HTTPException(400);
    const result = (result: object) => c.json({ jsonrpc: "2.0", id, result });
    const aliases = allowed.map(c => c.alias);
    if (method === "initialize") {
      if (!object(params) || typeof params.protocolVersion !== "string" || !object(params.capabilities) ||
          !object(params.clientInfo)) return rpcError(-32602, "Invalid parameters");
      return result({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "work-summary", version: "1.0" } });
    }
    if (method === "ping") return result({});
    if (method === "tools/list") return result({ tools: tools(aliases) });
    if (method !== "tools/call") return rpcError(-32601, "Method not found");
    if (!object(params) || !object(params.arguments)) return rpcError(-32602, "Invalid parameters");
    const args = params.arguments;
    const source = access.source;
    const asOf = source.context.asOf;
    let data;
    if (params.name === "get_work_summary" && keys(args, "period") && periods.some(p => p === args.period)) {
      const period = args.period as typeof periods[number];
      const summary = await timeSummary(source, false, new Set(allowed.map(c => c.clientId)));
      const { startDate, endDateExclusive, baselineSeconds, actual, candidates } = summary.periods[period];
      data = { aliases, asOf, period, startDate, endDateExclusive, actualSeconds: actual.seconds, candidates, baselineSeconds,
        utilizationPercent: actual.seconds === null ? null : 100 * actual.seconds / baselineSeconds };
    } else if (params.name === "get_client_forecast" && keys(args, "alias")) {
      const client = allowed.find(c => c.alias === args.alias);
      if (!client) return rpcError(-32602, "Invalid parameters");
      const month = summaryCalendar(source.context).month.startDate.slice(0, 7);
      const { clients: [row] } = await monthlyContracts(source, contracts, month, new Set([client.clientId]));
      data = { alias: client.alias, asOf, month, actualSeconds: row.actual.seconds, minimumSeconds: row.contract.minimumSeconds,
        maximumSeconds: row.contract.maximumSeconds, neededToMinimumSeconds: row.neededToMinimumSeconds,
        remainingToMaximumSeconds: row.remainingToMaximumSeconds, forecast: row.forecast };
    } else return rpcError(-32602, "Invalid parameters");
    await verify();
    return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  });
  return app;
}
