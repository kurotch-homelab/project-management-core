import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../database/index.ts";
import { readReview, updateReview, type ReportChange } from "./review.ts";
import { HTTPException } from "hono/http-exception";
import type { KeptSources, ReportSources } from "./plan.ts";
import { basisState, draftStanding, lockOwner, materialProject, nameable, shownVersion, readRouting, type Basis, type RevisionTime, type Routing } from "./standing.ts";
import type { OwnerScope } from "../sync/scope.ts";
import { connected, end, haltedNow, hold, Lost, markValue, release, renew, request, retryMs, seize, settle, takeNext, targetOf, type Cause, type Ticket, type Versions } from "./queue.ts";

export interface ReportTarget { scope: string; clientId: string; extensionId: string; period: string }
export interface Original { version: number; included: number; excluded: number; body: string }
export type ReportMethod = "bullets" | "ai";
export type ReportProvider = "claude" | "codex";
/** How a draft written by one of the owner's devices is coming along. */
export interface ReportGeneration {
  origin: "owner" | "auto";
  progress: "waiting" | "preparing" | "generating" | "checking" | null;
  /** Why it failed, or why it is waiting again. */
  reason: string | null;
  provider: ReportProvider | null;
  /** The display number of the device that is writing. */
  device: number | null;
  /** Texts finished on the way to the draft. */
  steps: number;
  sources: ReportSources | null;
}
export interface ReportJob {
  id: string;
  state: "pending" | "completed" | "denied" | "failed";
  original: Original | null;
  /** It could not be done yet. The server goes on by itself at that time. */
  retry?: { reason: string; at: string };
  /** Why it cannot be done with the installed version of the extension. It goes on with another one. */
  halted?: string;
  /** Why a draft from bullets failed. */
  reason?: string;
  /** An assignment or membership behind the finished text has changed since. */
  moved?: true;
  /** Present for drafts written by a device. */
  generation?: ReportGeneration;
}
type Generated = Omit<Original, "version"> & { basis?: Basis; provider?: ReportProvider; sources?: KeptSources };
export const settingKey = "scope=$1 AND client_id=$2 AND extension_id=$3";
export const periodKey = settingKey + " AND period=$4";
export const jobKey = periodKey + " AND id=$5";
export const targetParams = (t: ReportTarget) => [t.scope, t.clientId, t.extensionId, t.period];
const params = targetParams;
/** Keeps the setting from changing until the transaction ends. */
export async function lockSetting(db: PoolClient, target: ReportTarget) {
  const { rows } = await db.query<{ enabled: boolean; version: number }>(
    "SELECT enabled,version FROM public.client_extensions WHERE " + settingKey + " FOR SHARE", params(target).slice(0, 3));
  if (!rows[0]?.enabled) throw new HTTPException(403);
  return rows[0].version;
}

/** Serialize version allocation for this exact report. A hash collision only makes another writer wait. */
export function lockPeriod(db: PoolClient, target: ReportTarget) {
  return db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(params(target))]);
}

/** Saves a new version and completes its job. The caller has checked everything but the ticket. */
export async function completeJob(db: PoolClient, ticket: Ticket, output: Generated) {
  const target = targetOf(ticket);
  await lockPeriod(db, target);
  await db.query(`INSERT INTO public.report_originals (scope,client_id,extension_id,period,job_id,version,included,excluded,body)
    SELECT $1,$2,$3,$4,$5,COALESCE(MAX(version),0)+1,$6,$7,$8 FROM public.report_originals WHERE ${periodKey}`,
    [...params(target), ticket.id, output.included, output.excluded, output.body]);
  await settle(db, ticket, { to: "completed", basis: output.basis, summary: output.sources, provider: output.provider });
}

/** The name of a workspace can say as much as its text. Leave out those of other clients, also in earlier drafts. */
function shownSources(sources: KeptSources | null, clientId: string, routing: Routing): ReportSources | null {
  if (!sources?.places) return null;
  const { places, unused, ...counts } = sources;
  return { ...counts, workspaces: places.filter(([workspace, days]) => nameable(workspace, days, true, clientId, routing)).map(([workspace]) => workspace),
    unused: unused.filter(row => nameable(row.workspace, row.days, false, clientId, routing)).map(({ days: _, ...row }) => row) };
}

/** What a server does for a draft from bullets. Each step checks the session and permissions again. */
export interface BulletWork<T> {
  /** Resolves the session and its permissions, and prepares the reads, without any lock. */
  open(): Promise<OwnerScope>;
  /** Reads the time entries. Called once per transaction, with all locks held. */
  read(): Promise<void>;
  /** Chooses the input from them. */
  select(db: PoolClient, setting: number): Promise<T>;
  write(selected: T): Promise<Generated>;
  /** After they were read again, in the transaction that saves. False if the input has to be chosen again. */
  holds(db: PoolClient, output: Generated): Promise<boolean>;
}

export function reportStore(pool: Pool, versions: Versions, firstRetryMs = retryMs) {
  return {
    review(target: ReportTarget, id: string, version: number, check: () => Promise<OwnerScope>, operation?: ReportChange | { action: "export"; revision: number },
      { timeChanged = false, aligned }: { /** Whether the time entries have changed since, as far as it is known. */ timeChanged?: boolean;
        /** Reads the time again with the locks held, and refuses what a revision was given if it differs. */
        aligned?: { owner: OwnerScope; check(db: PoolClient, basis: unknown): Promise<RevisionTime> } } = {}) {
      return transaction(pool, async db => {
        if (aligned) await lockOwner(db, aligned.owner);
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        await lockPeriod(db, target);
        const period = params(target);
        const review = await readReview(db, period, id, !operation);
        if (operation?.action === "export") {
          const latest = review.revisions[0];
          if (!review.current || !latest.approvedAt || latest.revision !== operation.revision) throw new HTTPException(409);
        } else if (operation) {
          let time: RevisionTime | null = null;
          if (aligned) {
            const { rows: [job] } = await db.query<{ basis: unknown }>(`SELECT basis FROM public.report_jobs WHERE ${jobKey}`, [...period, id]);
            time = await aligned.check(db, job.basis);
          }
          await updateReview(db, period, review, operation, time);
        }
        // Re-resolve the active owner and catalog after any wait for the setting or report lock.
        const owner = await check();
        const { rows: [job] } = await db.query<{ basis: unknown }>(`SELECT basis - 'materials' - 'inherited' - 'records' - 'hours' AS basis FROM public.report_jobs WHERE ${jobKey}`, [...period, id]);
        const moved = basisState(job.basis, target.clientId, await readRouting(db, owner)) === "changed";
        if ((moved || timeChanged) && operation?.action === "approve" && !operation.moved) throw new HTTPException(409);
        return { ...review, ...(moved && { moved: true as const }) };
      });
    },

    reserve(target: ReportTarget, id: string, version: number, authorize: () => void, method: ReportMethod = "bullets") {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        authorize();
        // A replay can collide with both the request key and the period-qualified key.
        const added = await request(db, target, id, version, method);
        const { rowCount } = await db.query("SELECT 1 FROM public.report_jobs WHERE " + jobKey + " AND setting_version=$6", [...params(target), id, version]);
        if (!rowCount) throw new HTTPException(409);
        // The new one takes the place of those that wait for another version of the extension.
        if (added) for (const ticket of await seize(db, "(j.scope,j.client_id,j.extension_id,j.period)=($1,$2,$3,$4) AND j.state='pending' AND j.halted<>'{}' AND j.id<>$5", [...params(target), id])) {
          await end(db, ticket, { to: "failed" });
        }
        authorize();
      });
    },

    list(target: ReportTarget, id: string | undefined, authorize: () => void, owner: OwnerScope, version?: number) {
      return transaction(pool, async db => {
        const current = await lockSetting(db, target);
        if (version !== undefined && version !== current) throw new HTTPException(409);
        const args = params(target);
        args.push(id ?? "", markValue(versions));
        const { rows } = await db.query<ReportJob & { method: ReportMethod; generation: Omit<ReportGeneration, "sources"> & { sources: KeptSources | null }; basis: unknown }>(`SELECT j.id,j.state,j.method,j.reason,
          CASE WHEN j.state='pending' AND j.stage<>'write' AND ${haltedNow.replace("$2", "$6")} THEN j.reason END AS halted,
          CASE WHEN j.state='pending' AND j.stage<>'write' AND away.scope IS NOT NULL THEN json_build_object('reason',away.reason,'at',away.next_attempt_at)
            WHEN j.state='pending' AND j.reason IS NOT NULL AND j.attempts>0 THEN json_build_object('reason',j.reason,'at',j.next_attempt_at) END AS retry,
          j.basis - 'materials' - 'inherited' - 'records' - 'hours' AS basis,
          CASE WHEN o.job_id IS NOT NULL THEN json_build_object('version',o.version,'included',o.included,
            'excluded',o.excluded,'body',o.body) END AS original,
          CASE WHEN j.method='ai' THEN json_build_object('origin',j.origin,'reason',j.reason,'sources',j.summary,
            'progress',CASE WHEN j.state<>'pending' THEN NULL WHEN j.stage='write' THEN 'generating' WHEN j.stage='save' THEN 'checking'
              WHEN j.worker_until > public.report_clock() THEN 'preparing' ELSE 'waiting' END,
            'provider',coalesce(j.provider,r.provider),
            'device',(SELECT display_number FROM public.sync_devices d WHERE d.device_id=r.device_id),
            'steps',(SELECT count(*) FROM public.report_runs s WHERE (s.scope,s.client_id,s.extension_id,s.job_id)
              = (j.scope,j.client_id,j.extension_id,j.id) AND s.state='completed' AND NOT s.final)) END AS generation
          FROM (SELECT * FROM public.report_jobs WHERE ${periodKey} AND ($5='' OR id::text=$5) AND state NOT IN ('planned','skipped')
            ORDER BY created_at DESC,id DESC LIMIT 50) j
          LEFT JOIN public.report_originals o ON (o.scope,o.client_id,o.extension_id,o.period,o.job_id)
            = (j.scope,j.client_id,j.extension_id,j.period,j.id)
          LEFT JOIN public.report_runs r ON (r.scope,r.client_id,r.extension_id,r.job_id)
            = (j.scope,j.client_id,j.extension_id,j.id) AND r.state IN ('running','received')
          LEFT JOIN public.report_outages away ON away.scope=j.scope
          ORDER BY j.created_at DESC,j.id DESC`, args);
        const routing = await readRouting(db, owner);
        authorize();
        return rows.map(({ id, state, original, halted, retry, reason, method, generation, basis }) => ({ method, row: { id, state, original,
          ...(halted ? { halted } : retry && { retry: { reason: retry.reason, at: new Date(retry.at).toISOString() } }), ...(state === "failed" && method === "bullets" && reason && { reason }),
          ...(basisState(basis, target.clientId, routing) === "changed" && { moved: true }),
          ...(generation && { generation: { ...generation, sources: shownSources(generation.sources, target.clientId, routing) } }) } as ReportJob }));
      });
    },

    /** Takes this job for the session that asked for it, whenever its turn is. */
    take: (target: ReportTarget, id: string) => takeNext(pool, versions,
      "j.state='pending' AND j.method='bullets' AND (j.scope,j.client_id,j.extension_id,j.period,j.id)=($3,$4,$5,$6,$7)", [...params(target), id], { ready: false }),
    takeNext: () => takeNext(pool, versions, "j.state='pending' AND j.method='bullets'", []),
    connected: (scope: string) => connected(pool, versions, scope),

    /**
     * Works on bullets that were taken for this server. Another one can take them over when the ticket ends, so a stopped
     * server never blocks them, and only the holder can finish. Nothing is locked while `generate` writes.
     */
    async execute<T>(ticket: Ticket, work: BulletWork<T>, passed: Set<Cause>) {
      const target = targetOf(ticket);
      const renewal = setInterval(() => void renew(pool, ticket).catch(() => {}), 30_000);
      /** All locks, in the order everyone takes them, and then the entries. */
      const ready = async (db: PoolClient, owner: OwnerScope) => {
        await lockOwner(db, owner);
        if (await lockSetting(db, target) !== ticket.setting_version) throw new HTTPException(403);
        if (!await hold(db, ticket)) throw new Lost();
        await lockPeriod(db, target);
        await work.read();
      };
      try {
        for (let attempt = 0; attempt < 10; attempt++) {
          const owner = await work.open();
          const selected = await transaction(pool, async db => { await ready(db, owner); return work.select(db, ticket.setting_version); });
          const output = await work.write(selected);
          if (await transaction(pool, async db => {
            await ready(db, owner);
            if (!await work.holds(db, output)) return false;
            await completeJob(db, ticket, output);
            return true;
          })) return;
        }
        await settle(pool, ticket, { to: "failed", reason: "rewriteLimit" });
      } catch (error) { await release(pool, ticket, error, passed, firstRetryMs); } finally { clearInterval(renewal); }
    },

    /** Stops a draft that a device has not finished. It can be made from bullets instead, under the same request. */
    change(target: ReportTarget, id: string, version: number, action: "cancel" | "bullets", authorize: () => void) {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        const [ticket] = await seize(db, "(j.scope,j.client_id,j.extension_id,j.period,j.id)=($1,$2,$3,$4,$5) AND j.state='pending' AND j.method='ai'", [...params(target), id]);
        if (!ticket) {
          const { rowCount } = await db.query(`SELECT 1 FROM public.report_jobs WHERE ${jobKey}`, [...params(target), id]);
          throw new HTTPException(rowCount ? 409 : 404);
        }
        await end(db, ticket, action === "cancel" ? { to: "failed", reason: "cancelled" } : { to: "bullets", version });
        authorize();
      });
    },

    /** What has become of the sources of a saved draft. */
    async standing(target: ReportTarget, id: string, version: number, owner: OwnerScope, now: (routing: Routing) => Parameters<typeof draftStanding>[6]) {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        const { rows: [job] } = await db.query<{ basis: unknown }>(`SELECT basis FROM public.report_jobs WHERE ${jobKey} AND state='completed'`, [...params(target), id]);
        const { rows: [revision] } = await db.query<{ time: RevisionTime | null }>(`SELECT r.time FROM public.report_revisions r
          JOIN public.report_originals o ON (o.scope,o.client_id,o.extension_id,o.period,o.version)=(r.scope,r.client_id,r.extension_id,r.period,r.original_version)
          WHERE (o.scope,o.client_id,o.extension_id,o.period,o.job_id)=($1,$2,$3,$4,$5) ORDER BY r.revision DESC LIMIT 1`, [...params(target), id]);
        if (!job) throw new HTTPException(404);
        const routing = await readRouting(db, owner);
        return draftStanding(db, target.scope, target.clientId, job.basis, revision?.time ?? null, routing, now(routing));
      });
    },

    /**
     * The materials a finished draft was made from, oldest first, as far as they belong to the client now. The others are
     * only counted. Deleted and expired ones keep their place without the text.
     */
    async evidence(target: ReportTarget, id: string, version: number, offset: number, limit: number, owner: OwnerScope) {
      return transaction(pool, async db => {
        await lockOwner(db, owner);
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        const { rowCount } = await db.query(`SELECT 1 FROM public.report_jobs WHERE ${jobKey}`, [...params(target), id]);
        if (!rowCount) throw new HTTPException(404);
        const used = `SELECT DISTINCT ON (ref->>0) ref->>0 AS id, ref->>1 AS workspace, ref->>3 AS day FROM public.report_jobs,
          jsonb_array_elements(coalesce(basis->'inherited','[]')||coalesce(basis->'materials','[]')) AS ref WHERE ${jobKey} ORDER BY ref->>0`;
        const { rows: places } = await db.query<{ workspace: string; day: string; count: number }>(
          `SELECT workspace,day,count(*)::int AS count FROM (${used}) used GROUP BY workspace,day`, [...params(target), id]);
        const { rows: [{ texts }] } = await db.query<{ texts: number }>(`SELECT count(*)::int AS texts FROM (${used}) used
          JOIN public.report_materials m ON m.scope=$1 AND m.id=used.id AND m.text IS NOT NULL`, [...params(target), id]);
        const routing = await readRouting(db, owner);
        const shown = places.flatMap(({ workspace, day, count }) => {
          const projectId = materialProject(workspace, day, target.clientId, routing);
          return projectId ? [{ workspace, day, count, projectId }] : [];
        });
        const total = shown.reduce((sum, place) => sum + place.count, 0);
        const { rows } = await db.query<{ id: string; workspace: string; projectId: string; day: string; at: Date | null; kind: string | null; text: string | null }>(`
          WITH page AS (
            SELECT used.id,used.workspace,used.day,place.project_id,m.at FROM (${used}) used
            JOIN unnest($6::text[],$7::text[],$8::text[]) AS place(workspace,day,project_id) USING (workspace,day)
            LEFT JOIN public.report_materials m ON m.scope=$1 AND m.id=used.id
            ORDER BY used.day,m.at NULLS LAST,used.id LIMIT $9 OFFSET $10
          ) SELECT page.id,page.workspace,page.project_id AS "projectId",page.day,page.at,m.kind,m.text
          FROM page LEFT JOIN public.report_materials m ON m.scope=$1 AND m.id=page.id ORDER BY page.day,page.at NULLS LAST,page.id`,
        [...params(target), id, shown.map(p => p.workspace), shown.map(p => p.day), shown.map(p => p.projectId), limit, offset]);
        return { version: shownVersion(routing, texts), total, hidden: places.reduce((sum, place) => sum + place.count, 0) - total,
          materials: rows.map(row => ({ ...row, at: row.at?.toISOString() ?? null })) };
      });
    },
  };
}
