import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import type { Pool } from "pg";
import { extensionScopeKey, extensionView, type ExtensionScope } from "../extensions/registry.ts";
import { currentEntries, readEntries, type Entries, type EntryData, type EntrySource } from "./entries.ts";
import { localDraft, reportMonths, validPeriod, type ReportConfiguration } from "./materials.ts";
import { bulletInput, timeNow } from "./plan.ts";
import { firstProblem } from "./fields.ts";
import { divide, plainBody, replaceTexts, validTextChange } from "./parts.ts";
import type { reportStore, ReportTarget } from "./postgres.ts";
import { Away, connect, ExtensionFailure, extensionCode, lane, Later, refused, retryMs, targetOf, type Cause, type Ticket, type Versions } from "./queue.ts";
import { validChange, type ReportChange, type ShownReview } from "./review.ts";
import { checkedTime, readRouting, recorded, sameTime, stillHolds, type Basis, type Routing } from "./standing.ts";
import { hoursOf } from "./time.ts";

/** Shown in place of a project the connection no longer lists. */
export const unknownProject = "名前を確認できない案件";

export interface ReportSession {
  scope: ExtensionScope;
  clients: readonly { id: string; name: string }[];
  projects: readonly { id: string; name: string }[];
  timeZone: string;
  check(): void;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function settingVersion(value: string | undefined) {
  if (!value || !/^(0|[1-9][0-9]{0,9})$/.test(value) || Number(value) > 2147483647) throw new HTTPException(400);
  return Number(value);
}

/** One installed extension with reports. Every draft reads its time entries through the same source. */
export interface ReportProviderEntry { reports: ReportConfiguration; source: EntrySource<ReportSession> }

export function reportRoutes(providers: ReadonlyMap<string, ReportProviderEntry>, store: ReturnType<typeof reportStore>,
  resolve: () => Promise<ReportSession>, requestAccess: (c: Context) => { stamp: string; check(): void }, pool: Pool, versions: Versions, firstRetryMs = retryMs) {
  const app = new Hono();
  app.onError((error, c) => error instanceof HTTPException ? error.res ?? c.body(null, error.status) : c.body(null, 503));
  const projectNames = (session: ReportSession) => {
    const names = new Map(session.projects.map(project => [project.id, project.name]));
    return (id: string) => names.get(id) ?? unknownProject;
  };

  /** Without `checkOwner` the server goes on by itself with what the owner had asked for. */
  function write(ticket: Ticket, asking?: () => void) {
    const checkOwner = asking ?? (() => {});
    const target = targetOf(ticket), passed = new Set<Cause>();
    const { reports, source } = providers.get(target.extensionId)!;
    let session: ReportSession | undefined, early: readonly string[] = [];
    let data: EntryData = { rows: [], work: [] }, entries: Entries = new Map();
    /** The months granted now, in the session that asked for the draft. */
    function authorize() {
      checkOwner();
      if (!session) throw new HTTPException(403);
      // Who asked gets no draft after the connection was changed. Otherwise it waits for the connection.
      try { session.check(); } catch (error) { throw asking ? error : new Later("connectionChanged"); }
      const months = reportMonths(reports, session.scope, target.clientId);
      passed.add("extension");
      if (extensionScopeKey(session.scope) !== target.scope || !session.clients.some(c => c.id === target.clientId) ||
        !months.includes(target.period.slice(0, 7))) throw new HTTPException(403);
      return months;
    }
    return store.execute(ticket, {
      async open() {
        checkOwner();
        // A connection that cannot be looked up now says nothing about the permission.
        // Who asked just now and changed the connection meanwhile does not get it. Later it waits for the connection.
        session = await connect(pool, versions, target.scope, resolve, owner => extensionScopeKey(owner.scope), firstRetryMs)
          .catch(error => { throw asking && error instanceof Away && error.reason === "connectionChanged" ? new HTTPException(403) : error; });
        authorize();
        early = await source.prepare(session, target.period).catch(() => { throw new Later("sourceUnavailable"); });
        return session.scope;
      },
      async read() {
        data = await readEntries(source, reports.read?.bind(reports), session!, target.period, early, passed);
        entries = currentEntries(data, session!.scope, target.clientId, session!.timeZone);
        authorize();
      },
      async select(db, setting) {
        const routing = await readRouting(db, session!.scope, new Set(session!.projects.map(project => project.id)));
        authorize();
        return bulletInput(session!.scope, target, setting, session!.timeZone, routing, data, projectNames(session!));
      },
      async write({ input, excluded, basis }) {
        const body = await extensionCode(() => (reports.generate?.bind(reports) ?? localDraft)(input));
        if (typeof body !== "string" || body.includes("\0")) throw new ExtensionFailure("extensionFailed", true);
        return { body, included: input.materials.length, excluded, basis };
      },
      async holds(db, { basis }) {
        const months = authorize();
        const routing = await readRouting(db, session!.scope);
        // Time that was registered while the text was written belongs into it as well.
        return await stillHolds(db, { target, basis, routing, months, entries }) &&
          JSON.stringify(hoursOf(timeNow(target, basis!, session!.timeZone, routing, data, projectNames(session!)).projects)) === JSON.stringify(basis!.hours);
      },
    }, passed);
  }

  // What the owner asks for is done at once, one after another to spare the DB pool. Everything left over, also by
  // another server, is taken up in turn.
  let asked = Promise.resolve();
  function writeNow(target: ReportTarget, id: string, checkOwner: () => void) {
    asked = asked.then(async () => {
      const job = await store.take(target, id);
      if (job) await write(job, checkOwner);
    }).catch(() => { /* The database is away. The job has its turn later. */ });
  }
  const resume = lane(async () => {
    const job = await store.takeNext();
    if (job) await write(job);
    return !!job;
  });

  const path = "/:clientId/:extensionId/:period";
  async function context(c: Context) {
    const { clientId, extensionId, period } = c.req.param();
    const provider = providers.get(extensionId);
    if (!provider) throw new HTTPException(404);
    if (!validPeriod(period)) throw new HTTPException(400);
    const access = requestAccess(c);
    const session = await resolve();
    if (!session.clients.some(row => row.id === clientId)) throw new HTTPException(404);
    const scope = extensionScopeKey(session.scope);
    await store.connected(scope);
    const view = extensionView(scope, clientId, access.stamp);
    if (c.req.header("Extension-View-Scope") !== view) throw new HTTPException(409);
    function authorize() {
      access.check();
      session.check();
      if (!reportMonths(provider!.reports, session.scope, clientId).includes(period.slice(0, 7))) throw new HTTPException(403);
    }
    authorize();
    return { target: { scope, clientId, extensionId, period }, authorize, checkOwner: access.check, owner: session.scope, session, provider };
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
    writeNow(target, id, checkOwner);
    authorize();
    return c.json({ id }, 202);
  });
  app.get(path, async c => {
    const ids = c.req.queries("id");
    if (ids && (ids.length !== 1 || !uuid.test(ids[0]))) return c.body(null, 400);
    const { target, authorize, owner } = await context(c);
    const version = c.req.header("Extension-Setting-Version");
    const jobs = await store.list(target, ids?.[0], authorize, owner, version === undefined ? undefined : settingVersion(version));
    authorize();
    if (jobs.some(job => job.row.state === "pending" && job.method === "bullets")) void resume().catch(() => {});
    return c.json({ jobs: jobs.map(job => job.row) });
  });
  const original = path + "/:id";
  /** The time entries now, or null if they cannot be read. */
  async function present({ target, session, provider }: Awaited<ReturnType<typeof context>>) {
    try {
      const data = await readEntries(provider.source, provider.reports.read?.bind(provider.reports), session, target.period, await provider.source.prepare(session, target.period));
      const entries = currentEntries(data, session.scope, target.clientId, session.timeZone);
      return (routing: Routing) => ({ entries, time(basis: Basis) {
        const { projects, records } = timeNow(target, basis, session.timeZone, routing, data, projectNames(session));
        return { records, hours: hoursOf(projects) };
      } });
    } catch { return () => null; }
  }
  app.get(original + "/standing", async c => {
    const id = c.req.param("id")!, version = settingVersion(c.req.header("Extension-Setting-Version"));
    if (!uuid.test(id)) return c.body(null, 400);
    const session = await context(c);
    const standing = await store.standing(session.target, id, version, session.owner, await present(session));
    session.authorize();
    return c.json(standing);
  });
  async function review(c: Context, operation?: ReportChange | { action: "export"; revision: number }) {
    const id = c.req.param("id")!;
    const version = settingVersion(c.req.header("Extension-Setting-Version"));
    if (!uuid.test(id)) throw new HTTPException(400);
    const session = await context(c);
    // An approval is the owner's word for the text. Tell first if its time has changed.
    const timeChanged = operation?.action === "approve" && !operation.moved &&
      (await store.standing(session.target, id, version, session.owner, await present(session))).time === "changed";
    let aligned: Parameters<typeof store.review>[5];
    if (operation?.action === "save" && operation.time) {
      const given = operation.time, { provider, target, owner } = session;
      const early = await provider.source.prepare(session.session, target.period);
      aligned = { aligned: { owner, async check(db, basis) {
        if (!recorded(basis)) throw new HTTPException(409);
        const data = await readEntries(provider.source, undefined, session.session, target.period, early);
        session.authorize();
        const { projects, records } = timeNow(target, basis, session.session.timeZone, await readRouting(db, owner), data, projectNames(session.session));
        const time = { records, hours: hoursOf(projects) };
        // The time has changed once more since it was looked up. Look it up again and bring the text in line with that.
        if (!sameTime(given, checkedTime(time))) throw new HTTPException(409, { res: Response.json({ code: "timeChanged" }, { status: 409 }) });
        return time;
      } } };
    }
    const result = await store.review(session.target, id, version, async () => {
      session.authorize();
      const { owner } = await context(c);
      session.authorize();
      return owner;
    }, operation, aligned ?? { timeChanged });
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
    if (value.action === "bullets") writeNow(target, id, checkOwner);
    return c.body(null, 204);
  });
  app.get(original + "/materials", async c => {
    const offset = c.req.query("offset") ?? "0";
    if (!uuid.test(c.req.param("id")!) || !/^(0|[1-9][0-9]{0,6})$/.test(offset)) return c.body(null, 400);
    const version = settingVersion(c.req.header("Extension-Setting-Version"));
    const { target, authorize, owner } = await context(c);
    const evidence = await store.evidence(target, c.req.param("id")!, version, Number(offset), 50, owner);
    authorize();
    return c.json(evidence);
  });
  const splitting = (c: Context) => {
    const { reports } = providers.get(c.req.param("extensionId")!)!;
    return { split: reports.split?.bind(reports), write: reports.write?.bind(reports) };
  };
  app.get(original, async c => {
    const result = await review(c), { split } = splitting(c);
    return c.json({ ...result, revisions: result.revisions.map(row => ({ ...row, division: divide(split, row.body) })) } satisfies ShownReview);
  });
  app.post(original, bodyLimit({ maxSize: 1024 * 1024, onError: c => c.body(null, 413) }), async c => {
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const change: unknown = await c.req.json().catch(() => null);
    if (validTextChange(change)) {
      const { revision, approved, texts } = change;
      // A revision never changes, so what is put together here fits if it is still the latest one when it is saved.
      const latest = (await review(c)).revisions.at(-1)!;
      const result = latest.revision === revision ? replaceTexts(splitting(c), latest.body, texts) : { refused: "stale" as const };
      if ("refused" in result) {
        if (result.refused === "stale") return c.body(null, 409);
        return c.json(result.refused === "wrong" ? { code: "invalidText", text: result.text, error: result.error } : { code: "looksFixed", text: result.text }, 422);
      }
      if (!result.body.trim()) return c.body(null, 400);
      await review(c, { action: "save", revision, approved, body: result.body });
      return c.body(null, 204);
    }
    if (!validChange(change)) return c.body(null, 400);
    if (change.action === "approve") {
      const latest = (await review(c)).revisions.at(-1)!;
      if (latest.revision !== change.revision) return c.body(null, 409);
      const division = divide(splitting(c).split, latest.body);
      // Nobody can vouch for a text when it is unknown what is wrong with it.
      if (division.kind === "unreadable") return c.json({ code: "unreadable" }, 422);
      const wrong = division.kind === "parts" ? firstProblem(division.parts) : null;
      if (wrong !== null) return c.json({ code: "invalidText", text: wrong.text, error: wrong.reason }, 422);
    }
    await review(c, change);
    return c.body(null, 204);
  });
  app.get(original + "/:revision/markdown", async c => {
    const revision = c.req.param("revision")!;
    if (!/^[1-9][0-9]{0,9}$/.test(revision) || Number(revision) > 2147483647) return c.body(null, 400);
    const result = await review(c, { action: "export", revision: Number(revision) });
    const { body } = result.revisions[0], division = divide(splitting(c).split, body);
    if (division.kind === "unreadable") return c.json({ code: "unreadable" }, 422);
    const filename = `report-${c.req.param("period")}-${c.req.param("id")}-v${result.originalVersion}-r${revision}.md`;
    c.header("Content-Disposition", `attachment; filename="${filename}"`);
    c.header("Content-Type", "text/markdown; charset=utf-8");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(plainBody(body, division));
  });
  return { app, resume };
}
