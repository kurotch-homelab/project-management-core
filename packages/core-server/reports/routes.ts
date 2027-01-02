import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { extensionScopeKey, extensionView, type ExtensionScope, type InstalledExtension } from "../extensions/registry.ts";
import { validChange, type ReportChange } from "./review.ts";
import type { PoolClient } from "pg";
import type { ProjectMembership } from "../projects/membership.ts";
import { entryBasis } from "./plan.ts";
import { localDraft, reportMonths, selectMaterials, validPeriod } from "./materials.ts";
import type { reportStore, ReportTarget } from "./postgres.ts";

export interface ReportSession {
  scope: ExtensionScope;
  clients: readonly { id: string; name: string }[];
  projects: readonly { id: string; name: string }[];
  timeZone: string;
  memberships(reader?: PoolClient): Promise<ProjectMembership[]>;
  check(): void;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function settingVersion(value: string | undefined) {
  if (!value || !/^(0|[1-9][0-9]{0,9})$/.test(value) || Number(value) > 2147483647) throw new HTTPException(400);
  return Number(value);
}

export function reportRoutes(installed: readonly InstalledExtension[], store: ReturnType<typeof reportStore>,
  resolve: () => Promise<ReportSession>, requestAccess: (c: Context) => { stamp: string; check(): void }) {
  const providers = new Map(installed.flatMap(item => item.reports ? [[item.extension.id, item.reports] as const] : []));
  const app = new Hono();
  app.onError((error, c) => error instanceof HTTPException ? c.body(null, error.status) : c.body(null, 503));

  // A committed reservation belongs to the owner, independently of the browser connection.
  // One reader per app avoids exhausting the DB pool. The lease on the job also covers other server processes.
  let worker = Promise.resolve();
  const scheduled = new Set<string>();
  function schedule(target: ReportTarget, id: string, checkOwner: () => void) {
    const key = JSON.stringify([target, id]);
    if (scheduled.has(key)) return;
    scheduled.add(key);
    const reports = providers.get(target.extensionId)!;
    let session: ReportSession | undefined;
    function authorize() {
      checkOwner();
      if (!session) throw new HTTPException(403);
      session.check();
      if (extensionScopeKey(session.scope) !== target.scope || !session.clients.some(c => c.id === target.clientId) ||
        !reportMonths(reports, session.scope, target.clientId).includes(target.period.slice(0, 7))) throw new HTTPException(403);
    }
    worker = worker.then(() => store.execute(target, id, async () => {
      checkOwner();
      session = await resolve();
      authorize();
      if (!reports.read) throw new Error("Report source unavailable");
      const rows = await reports.read(session.scope, target.period);
      session.check();
      session = await resolve();
      authorize();
      const memberships = await session.memberships();
      const { input, excluded } = selectMaterials(session.scope, target.clientId, target.period, session.timeZone, memberships, rows);
      authorize();
      // A setting that was turned off while the source was read stops the text from being written at all.
      await store.enabled(target);
      const included = input.materials.length;
      const basis = entryBasis(input.materials, session.timeZone);
      const body = await (reports.generate ?? localDraft)(input);
      if (typeof body !== "string" || body.includes("\0")) throw new Error("Invalid draft");
      return { body, included, excluded, basis };
    }, authorize)).catch(() => {
      // Nothing was saved. Another server, a re-read or a replay of the request resumes it once the lease ends.
    }).finally(() => { scheduled.delete(key); });
  }

  const path = "/:clientId/:extensionId/:period";
  async function context(c: Context) {
    const { clientId, extensionId, period } = c.req.param();
    const reports = providers.get(extensionId);
    if (!reports) throw new HTTPException(404);
    if (!validPeriod(period)) throw new HTTPException(400);
    const access = requestAccess(c);
    const session = await resolve();
    if (!session.clients.some(row => row.id === clientId)) throw new HTTPException(404);
    const scope = extensionScopeKey(session.scope);
    const view = extensionView(scope, clientId, access.stamp);
    if (c.req.header("Extension-View-Scope") !== view) throw new HTTPException(409);
    function authorize() {
      access.check();
      session.check();
      if (!reportMonths(reports!, session.scope, clientId).includes(period.slice(0, 7))) throw new HTTPException(403);
    }
    authorize();
    return { target: { scope, clientId, extensionId, period }, authorize, checkOwner: access.check };
  }
  app.post(path, bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const value = await c.req.json().catch(() => null);
    if (!value || typeof value !== "object" || Object.keys(value).length !== ("method" in value ? 3 : 2) ||
      ("method" in value && value.method !== "ai" && value.method !== "bullets") ||
      !("id" in value) || typeof value.id !== "string" || !uuid.test(value.id) ||
      !("settingVersion" in value) || typeof value.settingVersion !== "number" || !Number.isInteger(value.settingVersion) ||
      value.settingVersion < 0 || value.settingVersion > 2147483647) return c.body(null, 400);
    const { target, authorize, checkOwner } = await context(c);
    const id = value.id.toLowerCase();
    await store.reserve(target, id, value.settingVersion, authorize, "method" in value && value.method === "ai" ? "ai" : "bullets");
    // A device comes for the others. A replay can name a job that was turned into bullets since.
    schedule(target, id, checkOwner);
    authorize();
    return c.json({ id }, 202);
  });
  app.get(path, async c => {
    const ids = c.req.queries("id");
    if (ids && (ids.length !== 1 || !uuid.test(ids[0]))) return c.body(null, 400);
    const { target, authorize, checkOwner } = await context(c);
    const version = c.req.header("Extension-Setting-Version");
    const jobs = await store.list(target, ids?.[0], authorize, version === undefined ? undefined : settingVersion(version));
    authorize();
    for (const { row, method } of jobs) if (row.state === "pending" && method === "bullets") schedule(target, row.id, checkOwner);
    return c.json({ jobs: jobs.map(job => job.row) });
  });
  const original = path + "/:id";
  async function review(c: Context, operation?: ReportChange | { action: "export"; revision: number }) {
    const id = c.req.param("id")!;
    const version = settingVersion(c.req.header("Extension-Setting-Version"));
    if (!uuid.test(id)) throw new HTTPException(400);
    const session = await context(c);
    const result = await store.review(session.target, id, version, async () => {
      session.authorize();
      await context(c);
      session.authorize();
    }, operation);
    session.authorize();
    return result;
  }
  app.post(original + "/generation", bodyLimit({ maxSize: 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const value: unknown = await c.req.json().catch(() => null);
    const id = c.req.param("id")!.toLowerCase();
    if (!uuid.test(id) || !value || typeof value !== "object" || Object.keys(value).length !== 1 || !("action" in value) ||
      (value.action !== "cancel" && value.action !== "bullets")) return c.body(null, 400);
    const version = settingVersion(c.req.header("Extension-Setting-Version"));
    const { target, authorize, checkOwner } = await context(c);
    await store.change(target, id, version, value.action, authorize);
    if (value.action === "bullets") schedule(target, id, checkOwner);
    return c.body(null, 204);
  });
  app.get(original + "/materials", async c => {
    const offset = c.req.query("offset") ?? "0";
    if (!uuid.test(c.req.param("id")!) || !/^(0|[1-9][0-9]{0,6})$/.test(offset)) return c.body(null, 400);
    const version = settingVersion(c.req.header("Extension-Setting-Version"));
    const { target, authorize } = await context(c);
    const evidence = await store.evidence(target, c.req.param("id")!, version, Number(offset), 50);
    authorize();
    return c.json(evidence);
  });
  app.get(original, async c => c.json(await review(c)));
  app.post(original, bodyLimit({ maxSize: 1024 * 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const change: unknown = await c.req.json().catch(() => null);
    if (!validChange(change)) return c.body(null, 400);
    await review(c, change);
    return c.body(null, 204);
  });
  app.get(original + "/:revision/markdown", async c => {
    const revision = c.req.param("revision")!;
    if (!/^[1-9][0-9]{0,9}$/.test(revision) || Number(revision) > 2147483647) return c.body(null, 400);
    const result = await review(c, { action: "export", revision: Number(revision) });
    const filename = `report-${c.req.param("period")}-${c.req.param("id")}-v${result.originalVersion}-r${revision}.md`;
    c.header("Content-Disposition", `attachment; filename="${filename}"`);
    c.header("Content-Type", "text/markdown; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(result.revisions[0].body);
  });
  return app;
}
