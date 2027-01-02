import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../database/index.ts";
import { readReview, updateReview, type ReportChange } from "./review.ts";
import { HTTPException } from "hono/http-exception";
import type { KeptSources, ReportSources } from "./plan.ts";
import { basisState, draftStanding, lockOwner, materialProject, nameable, shownVersion, readRouting, type Basis, type Routing } from "./standing.ts";
import type { OwnerScope } from "../sync/scope.ts";
import { giveBack, later, outcome, refused, retryMs, takeNext, workerFree, workerLease, type JobRow } from "./queue.ts";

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
/** The session that asks for bullets works on them at once. Their turn in the queue is for the case that it does not. */
const ownTurn = "interval '2 minutes'";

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

/** Saves a new version and completes its job. The caller holds the job row and has checked everything else. */
export async function completeJob(db: PoolClient, target: ReportTarget, id: string, output: Generated) {
  const args = [...params(target), id];
  await lockPeriod(db, target);
  await db.query(`INSERT INTO public.report_originals (scope,client_id,extension_id,period,job_id,version,included,excluded,body)
    SELECT $1,$2,$3,$4,$5,COALESCE(MAX(version),0)+1,$6,$7,$8 FROM public.report_originals WHERE ${periodKey}`,
    [...args, output.included, output.excluded, output.body]);
  await db.query(`UPDATE public.report_jobs SET state='completed',reason=NULL,worker=NULL,worker_until=NULL,basis=$6,summary=$7,provider=$8
    WHERE ${jobKey}`, [...args, output.basis ? JSON.stringify(output.basis) : null, output.sources ? JSON.stringify(output.sources) : null, output.provider ?? null]);
}

/** The devices learn it from their next heartbeat. */
export function discardRuns(db: PoolClient, target: ReportTarget, id: string) {
  return db.query(`UPDATE public.report_runs SET state='discarded',output=NULL,context=NULL
    WHERE ${settingKey} AND job_id=$4 AND state IN ('running','received')`, [...params(target).slice(0, 3), id]);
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

export function reportStore(pool: Pool, firstRetryMs = retryMs) {
  return {
    review(target: ReportTarget, id: string, version: number, check: () => Promise<OwnerScope>, operation?: ReportChange | { action: "export"; revision: number },
      /** Whether the time entries have changed since, as far as it is known. */ timeChanged = false) {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        await lockPeriod(db, target);
        const period = params(target);
        const review = await readReview(db, period, id, !operation);
        if (operation?.action === "export") {
          const latest = review.revisions[0];
          if (!review.current || !latest.approvedAt || latest.revision !== operation.revision) throw new HTTPException(409);
        } else if (operation) {
          await updateReview(db, period, review, operation);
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
        const args = [...params(target), id];
        // A replay can collide with both the request key and the period-qualified key.
        await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version,method,next_attempt_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+CASE WHEN $7='bullets' THEN ${ownTurn} ELSE interval '0' END) ON CONFLICT DO NOTHING`, [...args, version, method]);
        const { rowCount } = await db.query("SELECT 1 FROM public.report_jobs WHERE " + jobKey + " AND setting_version=$6", [...args, version]);
        if (!rowCount) throw new HTTPException(409);
        authorize();
      });
    },

    list(target: ReportTarget, id: string | undefined, authorize: () => void, owner: OwnerScope, version?: number) {
      return transaction(pool, async db => {
        const current = await lockSetting(db, target);
        if (version !== undefined && version !== current) throw new HTTPException(409);
        const args = params(target);
        if (id) args.push(id);
        const { rows } = await db.query<ReportJob & { method: ReportMethod; generation: Omit<ReportGeneration, "sources"> & { sources: KeptSources | null }; basis: unknown }>(`SELECT j.id,j.state,j.method,j.reason,
          CASE WHEN j.state='pending' AND j.reason IS NOT NULL AND j.attempts>0 THEN json_build_object('reason',j.reason,'at',j.next_attempt_at) END AS retry,
          j.basis - 'materials' - 'inherited' - 'records' - 'hours' AS basis,
          CASE WHEN o.job_id IS NOT NULL THEN json_build_object('version',o.version,'included',o.included,
            'excluded',o.excluded,'body',o.body) END AS original,
          CASE WHEN j.method='ai' THEN json_build_object('origin',j.origin,'reason',j.reason,'sources',j.summary,
            'progress',CASE WHEN j.state<>'pending' THEN NULL WHEN r.state='running' THEN 'generating' WHEN r.state='received' THEN 'checking'
              WHEN j.worker_until > clock_timestamp() THEN 'preparing' ELSE 'waiting' END,
            'provider',coalesce(j.provider,r.provider),
            'device',(SELECT display_number FROM public.sync_devices d WHERE d.device_id=r.device_id),
            'steps',(SELECT count(*) FROM public.report_runs s WHERE (s.scope,s.client_id,s.extension_id,s.job_id)
              = (j.scope,j.client_id,j.extension_id,j.id) AND s.state='completed' AND NOT s.final)) END AS generation
          FROM (SELECT * FROM public.report_jobs WHERE ${id ? jobKey : periodKey}
            ORDER BY created_at DESC,id DESC LIMIT 50) j
          LEFT JOIN public.report_originals o ON (o.scope,o.client_id,o.extension_id,o.period,o.job_id)
            = (j.scope,j.client_id,j.extension_id,j.period,j.id)
          LEFT JOIN public.report_runs r ON (r.scope,r.client_id,r.extension_id,r.job_id)
            = (j.scope,j.client_id,j.extension_id,j.id) AND r.state IN ('running','received')
          ORDER BY j.created_at DESC,j.id DESC`, args);
        const routing = await readRouting(db, owner);
        authorize();
        return rows.map(({ id, state, original, retry, reason, method, generation, basis }) => ({ method, row: { id, state, original,
          ...(retry && { retry: { reason: retry.reason, at: new Date(retry.at).toISOString() } }), ...(state === "failed" && method === "bullets" && reason && { reason }),
          ...(basisState(basis, target.clientId, routing) === "changed" && { moved: true }),
          ...(generation && { generation: { ...generation, sources: shownSources(generation.sources, target.clientId, routing) } }) } as ReportJob }));
      });
    },

    /** Takes this job for the session that asked for it, whenever its turn is. */
    async take(target: ReportTarget, id: string): Promise<JobRow | undefined> {
      const { rows } = await pool.query<JobRow>(`UPDATE public.report_jobs SET worker=$6,worker_until=clock_timestamp()+${workerLease}
        WHERE ${jobKey} AND state='pending' AND method='bullets' AND ${workerFree} RETURNING scope,client_id,extension_id,period,id,setting_version,worker`, [...params(target), id, randomUUID()]);
      return rows[0];
    },
    takeNext: (extensionIds: readonly string[]) => takeNext(pool, "j.method='bullets' AND j.extension_id=ANY($2)", [extensionIds]),

    /**
     * Works on bullets that were taken for this server. Another one can take them over when the lease ends, so a stopped
     * server never blocks them, and only the holder can finish. Nothing is locked while `generate` writes.
     */
    async execute<T>(job: JobRow, work: BulletWork<T>) {
      const target: ReportTarget = { scope: job.scope, clientId: job.client_id, extensionId: job.extension_id, period: job.period };
      const args = [...params(target), job.id, job.worker];
      const renewal = setInterval(() => void pool.query(`UPDATE public.report_jobs SET worker_until=clock_timestamp()+${workerLease}
        WHERE ${jobKey} AND worker=$6`, args).catch(() => {}), 30_000);
      const held = async (db: PoolClient) => (await db.query<{ attempts: number }>(`SELECT attempts FROM public.report_jobs WHERE ${jobKey} AND state='pending' AND worker=$6 FOR UPDATE`, args)).rows[0];
      /** All locks, in the order everyone takes them, and then the entries. False if another server has the job. */
      const ready = async (db: PoolClient, owner: OwnerScope) => {
        await lockOwner(db, owner);
        if (await lockSetting(db, target) !== job.setting_version) throw new HTTPException(403);
        if (!await held(db)) return false;
        await lockPeriod(db, target);
        await work.read();
        return true;
      };
      let failure: unknown;
      try {
        for (let attempt = 0; attempt < 10; attempt++) {
          const owner = await work.open();
          const selected = await transaction(pool, async db => await ready(db, owner) ? { input: await work.select(db, job.setting_version) } : null);
          if (!selected) return;
          const output = await work.write(selected.input);
          const finished = await transaction(pool, async db => {
            if (!await ready(db, owner)) return true;
            if (!await work.holds(db, output)) return false;
            await completeJob(db, target, job.id, output);
            return true;
          });
          if (finished) return;
        }
      } catch (error) { failure = error ?? new Error(); } finally { clearInterval(renewal); }
      await giveBack(() => transaction(pool, async db => {
        const row = await held(db);
        if (!row) return;
        const result = failure === undefined ? { state: "failed" as const, reason: "rewriteLimit" } : outcome(failure, row.attempts);
        if ("later" in result) await db.query(`UPDATE public.report_jobs SET reason=$7,worker=NULL,worker_until=NULL,${later(firstRetryMs)} WHERE ${jobKey} AND worker=$6`, [...args, result.reason]);
        else await db.query(`UPDATE public.report_jobs SET state=$7,reason=$8,worker=NULL,worker_until=NULL WHERE ${jobKey} AND worker=$6`, [...args, result.state, result.reason]);
      }), firstRetryMs);
    },

    /** Stops a draft that a device has not finished. It can be made from bullets instead, under the same request. */
    change(target: ReportTarget, id: string, version: number, action: "cancel" | "bullets", authorize: () => void) {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        const args = [...params(target), id];
        const { rows: [job] } = await db.query<{ state: string; method: ReportMethod }>(
          `SELECT state,method FROM public.report_jobs WHERE ${jobKey} FOR UPDATE`, args);
        if (!job) throw new HTTPException(404);
        if (job.state !== "pending" || job.method !== "ai") throw new HTTPException(409);
        await discardRuns(db, target, id);
        await db.query(action === "cancel"
          ? `UPDATE public.report_jobs SET state='failed',reason='cancelled',worker=NULL,worker_until=NULL WHERE ${jobKey}`
          : `UPDATE public.report_jobs SET method='bullets',origin='owner',setting_version=$6,reason=NULL,attempts=0,next_attempt_at=clock_timestamp()+${ownTurn},summary=NULL,worker=NULL,worker_until=NULL WHERE ${jobKey}`,
        action === "cancel" ? args : [...args, version]);
        authorize();
      });
    },

    /** What has become of the sources of a saved draft. */
    async standing(target: ReportTarget, id: string, version: number, owner: OwnerScope, now: (routing: Routing) => Parameters<typeof draftStanding>[5]) {
      return transaction(pool, async db => {
        if (await lockSetting(db, target) !== version) throw new HTTPException(409);
        const { rows: [job] } = await db.query<{ basis: unknown }>(`SELECT basis FROM public.report_jobs WHERE ${jobKey} AND state='completed'`, [...params(target), id]);
        if (!job) throw new HTTPException(404);
        const routing = await readRouting(db, owner);
        return draftStanding(db, target.scope, target.clientId, job.basis, routing, now(routing));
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
