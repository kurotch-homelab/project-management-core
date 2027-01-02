import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { isContractMonth } from "../contracts/index.ts";
import { reportMonths } from "../reports/materials.ts";
import { extensionScopeKey, extensionView, scopedExtension, type ExtensionConfiguration, type ExtensionScope, type InstalledExtension } from "./registry.ts";
import type { extensionStore, ExtensionHistory, ExtensionOperation } from "./postgres.ts";

interface Client { id: string; name: string }
export interface ExtensionDirectory {
  clients: Client[];
  clientId: string | null;
  extensions: {
    id: string; name: string; enabled: boolean; version: number;
    screenMonths: string[]; screenGrantsUnavailable?: true;
    /** The extension offers reports, whether or not it is enabled for this client. */
    reports?: true;
    reportMonths?: string[]; reportGrantsUnavailable?: true;
  }[];
  history: ExtensionHistory[];
}

interface Session {
  scope: ExtensionScope;
  clients: Client[];
  stamp: string;
  check(): void;
}

const empty: ExtensionDirectory = { clients: [], clientId: null, extensions: [], history: [] };

function requestedClient(c: Context) {
  const ids = c.req.queries("clientId");
  if (ids && ids.length !== 1) throw new HTTPException(400, { res: c.body(null, 400) });
  return ids?.[0];
}

export function emptyExtensionDirectory(c: Context) {
  return requestedClient(c) === undefined ? c.json(empty) : c.body(null, 404);
}

function validUpdate(value: unknown): value is { enabled: boolean; version: number } {
  if (!value || typeof value !== "object" || !("enabled" in value) || !("version" in value)) return false;
  return Object.keys(value).length === 2 && typeof value.enabled === "boolean" && typeof value.version === "number" &&
    Number.isInteger(value.version) && value.version >= 0 && value.version < 2147483647;
}

export function extensionRoutes(configuration: ExtensionConfiguration | undefined,
  store: ReturnType<typeof extensionStore> | null, resolve: (c: Context) => Promise<Session>) {
  const installed = new Map(configuration?.installed.map(item => [item.extension.id, item]));
  if (installed.size !== (configuration?.installed.length ?? 0)) throw new Error("Duplicate extension ID");
  const app = new Hono();
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.body(null, 503));

  async function clientSession(c: Context, requested: string | undefined) {
    const session = await resolve(c);
    const clients = session.clients.map(({ id, name }) => ({ id, name }));
    const clientId = requested ?? clients[0]?.id;
    if (requested !== undefined && !clients.some(client => client.id === requested)) throw new HTTPException(404);
    if (!clientId) return null;
    if (!configuration || !store) throw new HTTPException(503);
    const scope = extensionScopeKey(session.scope);
    const view = extensionView(scope, clientId, session.stamp);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("Extension-View-Scope") !== view) throw new HTTPException(409);
    session.check();
    return { clients, clientId, scope, view, store, identity: session.scope, check: session.check,
      forExtension: (item: InstalledExtension) => scopedExtension(configuration, item, session.scope, clientId) };
  }

  app.get("/", async c => {
    if (!installed.size) return emptyExtensionDirectory(c);
    const client = await clientSession(c, requestedClient(c));
    if (!client) return c.json(empty);
    const { settings, history } = await client.store.list(client.scope, client.clientId);
    client.check();
    const extensions = [...installed].map(([id, item]) => {
      const { enabled, version } = settings.get(id) ?? { enabled: false, version: 0 };
      const entry: ExtensionDirectory["extensions"][number] = { id, name: item.name, enabled, version, screenMonths: [], ...(item.reports && { reports: true }) };
      if (enabled && item.reports) {
        try { entry.reportMonths = reportMonths(item.reports, client.identity, client.clientId); }
        catch { entry.reportGrantsUnavailable = true; }
      }
      if (!enabled || !item.extension.handlers.screen) return entry;
      try {
        return { ...entry, screenMonths: client.forExtension(item).screenMonths };
      } catch {
        return { ...entry, screenGrantsUnavailable: true as const };
      }
    });
    client.check();
    c.header("Extension-View-Scope", client.view);
    return c.json({ clients: client.clients, clientId: client.clientId, extensions, history } satisfies ExtensionDirectory);
  });

  async function target(c: Context) {
    const extensionId = c.req.param("extensionId")!;
    const extension = installed.get(extensionId);
    if (!extension) throw new HTTPException(404);
    const client = await clientSession(c, c.req.param("clientId"));
    if (!client) throw new HTTPException(404);
    return { ...client, extension, key: { scope: client.scope, clientId: client.clientId, extensionId } };
  }

  const path = "/:clientId/:extensionId";
  app.put(path, bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const input = await c.req.json().catch(() => null);
    if (!validUpdate(input)) return c.body(null, 400);
    const client = await target(c);
    const updated = await client.store.update(client.key, input.enabled, input.version, client.check, client.identity);
    client.check();
    return c.body(null, updated ? 204 : 409);
  });

  async function run(c: Context, operation: ExtensionOperation) {
    const client = await target(c);
    const result = await client.store.run(client.key, operation, client.check,
      (month, surface) => client.forExtension(client.extension).prepare(month, surface));
    client.check();
    return result.status === 200 ? c.json(result.body) : c.body(null, result.status);
  }
  app.post(`${path}/jobs/:jobId/start` as const, c => {
    const jobId = c.req.param("jobId");
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(jobId)) return c.body(null, 400);
    return run(c, { jobId });
  });
  app.post(`${path}/:month/:surface` as const, c => {
    const { month, surface } = c.req.param();
    if (!isContractMonth(month) || (surface !== "screen" && surface !== "api" && surface !== "job")) return c.body(null, 400);
    const version = c.req.header("Extension-Setting-Version");
    if (version !== undefined && (!/^(0|[1-9][0-9]{0,9})$/.test(version) || Number(version) > 2147483647)) {
      return c.body(null, 400);
    }
    return run(c, { month, surface, version: version === undefined ? undefined : Number(version) });
  });
  return app;
}
