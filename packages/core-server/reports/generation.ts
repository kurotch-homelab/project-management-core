import { createHash, randomBytes, randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { lockAuthorizedDevice, sha256, type AuthorizedDevice } from "../sync/auth.ts";
import { transaction } from "../sync/transaction.ts";
import { deviceOwner } from "./material-store.ts";
import { reportMonths } from "./materials.ts";
import { planNext, reportVersions, timeNow, type KeptSources } from "./plan.ts";
import { completeJob, discardRuns, jobKey, lockPeriod, lockSetting, targetParams,
  type ReportProvider, type ReportTarget } from "./postgres.ts";
import { again, giveBack, jobColumns, workerFree, lane, Later, later, outcome, refused, retryMs, takeNext, type JobRow } from "./queue.ts";
import { unknownProject, type ReportProviderEntry, type ReportSession } from "./routes.ts";
import { finishReport, readReport, splitSections, type FinishContext, type ReportVersion } from "./sections.ts";
import { currentEntries, readEntries } from "./entries.ts";
import { lockOwner, readRouting, stillHolds, type Basis, type Routing } from "./standing.ts";
import { hoursOf, type RegisteredTime } from "./time.ts";
import type { ReportPromptContext } from "./prompts.ts";

export type RunError = "notInstalled" | "notSignedIn" | "limitReached" | "timeout" | "failed";
export type RunResult = { text: string } | { error: RunError };

type Job = ReportTarget & { id: string; version: number; worker: string };
const jobOf = (row: Omit<JobRow, "worker"> & { worker?: string }): Job => ({ scope: row.scope, clientId: row.client_id, extensionId: row.extension_id,
  period: row.period, id: row.id, version: row.setting_version, worker: row.worker ?? "" });
const args = (job: Job) => [...targetParams(job), job.id];
const runOfJob = "(r.scope,r.client_id,r.extension_id,r.job_id)=(j.scope,j.client_id,j.extension_id,j.id)";
const revoked = "EXISTS (SELECT 1 FROM public.sync_devices d WHERE d.device_id=r.device_id AND d.revoked_at IS NOT NULL)";
const leaseTime = "interval '3 minutes'";
// The device stops after 15 minutes. One more lets it report that.
const longestRun = "interval '16 minutes'";
/** Attempts that came to nothing because something changed, whatever it was. They are not failures, but they end somewhere. */
const mostRewrites = 10;
const longestWait = "interval '7 days'";

export function reportGeneration(pool: Pool, providers: ReadonlyMap<string, ReportProviderEntry>, resolve: () => Promise<ReportSession>, firstRetryMs = retryMs) {
  /** A job whose connection is not the selected one waits. One that lost its permission ends. */
  async function open(job: Job) {
    const provider = providers.get(job.extensionId);
    if (!provider) throw new Later("sourceUnavailable");
    let session: ReportSession;
    try { session = await resolve(); } catch { throw new Later("sourceUnavailable"); }
    /**
     * The time entries as they are now. Called once per transaction, with all locks held, so that every change made here
     * is either seen or has to wait. What changes in the other service meanwhile cannot be seen.
     */
    async function read() {
      const data = await readEntries(provider!.source, provider!.reports.read?.bind(provider!.reports), session, job.period, early);
      return { data, entries: currentEntries(data, session.scope, job.clientId, session.timeZone) };
    }
    /** The months granted now. */
    function authorize() {
      try { session.check(); } catch { throw new Later("connectionChanged"); }
      if (extensionScopeKey(session.scope) !== job.scope) throw new Later("connectionChanged");
      const months = reportMonths(provider!.reports, session.scope, job.clientId);
      if (!session.clients.some(client => client.id === job.clientId) || !months.includes(job.period.slice(0, 7))) throw new HTTPException(403);
      return months;
    }
    authorize();
    const names = new Map(session.projects.map(project => [project.id, project.name]));
    const early = await provider.source.prepare(session, job.period).catch(() => { throw new Later("sourceUnavailable"); });
    return { provider, session, authorize, read, names, projectName: (id: string) => names.get(id) ?? unknownProject };
  }

  async function checkSetting(db: PoolClient, job: Job) {
    if (await lockSetting(db, job) !== job.version) throw new HTTPException(403);
  }

  const holds = async (db: PoolClient, job: Job) => (await db.query(
    `SELECT 1 FROM public.report_jobs WHERE ${jobKey} AND state='pending' AND method='ai' AND worker=$6 FOR UPDATE`, [...args(job), job.worker])).rowCount === 1;

  async function end(db: PoolClient, job: Job, state: "failed" | "denied", reason: string | null) {
    await discardRuns(db, job, job.id);
    await db.query(`UPDATE public.report_jobs SET state=$6,reason=$7,worker=NULL,worker_until=NULL WHERE ${jobKey}`, [...args(job), state, reason]);
  }

  /** Puts a job back after work on it stopped early. Its next turn is behind those that are due by then. */
  async function release(job: Job, error: unknown) {
    await giveBack(() => transaction(pool, async db => {
      if (!await holds(db, job)) return true;
      const { rows: [{ attempts }] } = await db.query<{ attempts: number }>(`SELECT attempts FROM public.report_jobs WHERE ${jobKey}`, args(job));
      const result = outcome(error, attempts);
      if ("later" in result) await db.query(`UPDATE public.report_jobs SET worker=NULL,worker_until=NULL,reason=$6,${result.atOnce ? again : later(firstRetryMs)} WHERE ${jobKey}`, [...args(job), result.reason]);
      else await end(db, job, result.state, result.reason);
      return true;
    }), firstRetryMs);
  }

  const rewrites = async (db: PoolClient, job: Job) => (await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.report_runs
    WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='discarded'`, [job.scope, job.clientId, job.extensionId, job.id])).rows[0].count;

  /** Writes it again from what there is now, unless that has happened too often. */
  async function rewrite(db: PoolClient, job: Job) {
    await discardRuns(db, job, job.id);
    if (await rewrites(db, job) >= mostRewrites) await end(db, job, "failed", "rewriteLimit");
    else await db.query(`UPDATE public.report_jobs SET worker=NULL,worker_until=NULL,reason='changed',${again} WHERE ${jobKey}`, args(job));
  }

  /** What is needed to tell whether an attempt was still about the client. Null if that cannot be read now. */
  const present = (job: Job) => open(job).catch(() => null);

  /** An attempt whose sources have changed says nothing about the writer. The caller holds all locks. */
  async function outdated(db: PoolClient, job: Job, basis: Basis, now: Awaited<ReturnType<typeof present>>) {
    if (!now) return true;
    try {
      const { entries } = await now.read();
      return !await stillHolds(db, { target: job, basis, routing: await readRouting(db, now.session.scope), months: now.authorize(), entries });
    } catch (error) {
      if (refused(error) || error instanceof Later) return true;
      throw error;
    }
  }

  /** Another device or CLI that has asked for work lately and has not refused this job. */
  const alternative = async (db: PoolClient, job: Job) => (await db.query(`
    SELECT 1 FROM public.report_generators g JOIN public.sync_devices d USING (device_id), unnest(g.providers) AS offered(provider)
    WHERE g.scope=$1 AND g.claimed_at > clock_timestamp()-interval '24 hours'
      AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp())
      AND NOT EXISTS (SELECT 1 FROM public.report_runs r WHERE r.scope=$1 AND r.client_id=$2 AND r.extension_id=$3 AND r.job_id=$4
        AND r.state='refused' AND (r.device_id,r.provider)=(g.device_id,offered.provider)) LIMIT 1`,
  [job.scope, job.clientId, job.extensionId, job.id])).rowCount === 1;

  /** Decides about a job after one of its runs ended without a text. The caller holds the job row. */
  async function afterFailure(db: PoolClient, job: Job, step: string, error: string, kind: "refused" | "failed" | "lapsed") {
    if (kind === "refused") {
      if (!await alternative(db, job)) return end(db, job, "failed", error);
    } else {
      const { rows: [{ count }] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.report_runs
        WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND step=$5 AND state IN ('failed','lapsed')`,
      [job.scope, job.clientId, job.extensionId, job.id, step]);
      if (count >= 2) return end(db, job, "failed", error);
    }
    await db.query(`UPDATE public.report_jobs SET reason=$6,worker=NULL,worker_until=NULL,${again} WHERE ${jobKey}`, [...args(job), error]);
  }

  /** Gives back the jobs of devices that stopped extending their lease, or that the owner does not trust any more. */
  async function lapse() {
    const { rows } = await pool.query<{ run: string; basis: Basis } & JobRow>(`SELECT r.id AS run,r.basis,${jobColumns.split(",").map(c => "j." + c).join(",")}
      FROM public.report_runs r JOIN public.report_jobs j ON ${runOfJob}
      WHERE r.state='running' AND (r.lease_until <= clock_timestamp() OR ${revoked})`);
    for (const row of rows) {
      const job = jobOf(row);
      const now = await present(job);
      await transaction(pool, async db => {
        await lockOwner(db, row.basis.owner);
        const { rows: [current] } = await db.query<{ state: string }>(`SELECT state FROM public.report_jobs WHERE ${jobKey} FOR UPDATE`, args(job));
        const { rows: [run] } = await db.query<{ step: string; withdrawn: boolean }>(`SELECT step,${revoked} AS withdrawn FROM public.report_runs r
          WHERE id=$1 AND state='running' AND (lease_until <= clock_timestamp() OR ${revoked}) FOR UPDATE OF r`, [row.run]);
        if (!run || current.state !== "pending") return true;
        // Neither a withdrawn device nor an outdated attempt is a failure of the job.
        if (run.withdrawn || await outdated(db, job, row.basis, now)) { await rewrite(db, job); return true; }
        await db.query("UPDATE public.report_runs SET state='lapsed',error='interrupted',context=NULL WHERE id=$1", [row.run]);
        await afterFailure(db, job, run.step, "interrupted", "lapsed");
        return true;
      });
    }
  }

  /** The job whose turn it is among those this device can still try with one of its programs. */
  async function take(device: AuthorizedDevice, scope: string, offered: readonly ReportProvider[]) {
    const row = await takeNext(pool, `j.method='ai' AND j.scope=$2 AND j.extension_id=ANY($4)
      AND NOT EXISTS (SELECT 1 FROM public.report_runs r WHERE ${runOfJob} AND r.state IN ('running','received'))
      AND EXISTS (SELECT 1 FROM unnest($5::text[]) AS mine(provider) WHERE NOT EXISTS (SELECT 1 FROM public.report_runs r
        WHERE ${runOfJob} AND r.state='refused' AND r.device_id=$3 AND r.provider=mine.provider))
      -- An automatic monthly report reads the daily ones started with it.
      AND NOT (j.origin='auto' AND length(j.period)=7 AND EXISTS (SELECT 1 FROM public.report_jobs d
        WHERE (d.scope,d.client_id,d.extension_id)=(j.scope,j.client_id,j.extension_id) AND d.state='pending' AND d.method='ai'
          AND d.origin='auto' AND length(d.period)=10 AND left(d.period,7)=j.period))`, [scope, device.deviceId, [...providers.keys()], offered]);
    if (!row) return null;
    const job = jobOf(row);
    const { rows: tried } = await pool.query<{ provider: ReportProvider }>(`SELECT DISTINCT provider FROM public.report_runs
      WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='refused' AND device_id=$5`, [job.scope, job.clientId, job.extensionId, job.id, device.deviceId]);
    const { rows: [preference] } = await pool.query<{ provider: ReportProvider }>("SELECT provider FROM public.report_preferences WHERE scope=$1", [scope]);
    const able = offered.filter(name => !tried.some(row => row.provider === name));
    return { job, provider: able.find(name => name === (preference?.provider ?? "claude")) ?? able[0] };
  }

  /**
   * Chooses what belongs to the client, writes the prompt and hands it out in one transaction. The owner's choices
   * cannot change between the selection and the lease. Null when another server or request was faster.
   */
  async function handOut(job: Job, device: AuthorizedDevice, cli: ReportProvider) {
    const { provider, session, authorize, read, names, projectName } = await open(job);
    const secret = randomBytes(32).toString("base64url");
    const jobId = randomUUID();
    return await transaction(pool, async db => {
      await lockOwner(db, session.scope);
      await checkSetting(db, job);
      if (!await holds(db, job)) return undefined;
      await lockPeriod(db, job);
      if (await lockAuthorizedDevice(db, device) === undefined) throw new Later(null, true);
      if (await rewrites(db, job) >= mostRewrites) { await end(db, job, "failed", "rewriteLimit"); return { empty: true as const }; }
      const { data, entries } = await read();
      const routing = await readRouting(db, session.scope, new Set(names.keys()));
      async function confirm(basis: Basis) {
        if (!await stillHolds(db, { target: job, basis, routing, months: authorize(), entries, device: { id: device.deviceId } })) throw new Later("changed");
      }
      const { rows: [{ versions }] } = await db.query<{ versions: ReportVersion[] | null }>(`SELECT report_versions AS versions FROM public.report_jobs WHERE ${jobKey}`, args(job));
      const next = await planNext(db, { versions, target: job, scope: session.scope, clientName: session.clients.find(c => c.id === job.clientId)!.name,
        projectName, timeZone: session.timeZone, reports: provider.reports,
        routing, months: authorize(), setting: job.version, data, entries, confirm });
      if (next.kind === "empty") {
        await end(db, job, "failed", "noMaterials");
        await db.query(`UPDATE public.report_jobs SET summary=$6 WHERE ${jobKey}`, [...args(job), JSON.stringify(next.sources)]);
        return { empty: true as const };
      }
      // The extension can have taken its time over the format. Only its own grants and the clock can have moved.
      await confirm(next.basis);
      await db.query(`INSERT INTO public.report_runs (id,scope,client_id,extension_id,job_id,device_id,provider,step,step_digest,final,
          max_output,basis,summary,lease_digest,context,lease_until,deadline)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,clock_timestamp()+${leaseTime},clock_timestamp()+${longestRun})`,
      [jobId, job.scope, job.clientId, job.extensionId, job.id, device.deviceId, cli, next.step, next.digest, next.final,
        next.maxOutput, JSON.stringify(next.basis), JSON.stringify(next.sources), sha256(secret),
        next.finish ? JSON.stringify(next.finish) : null]);
      await db.query(`UPDATE public.report_jobs SET worker=NULL,worker_until=NULL,attempts=0,reason=NULL,summary=$6,
          report_versions=coalesce(report_versions,$7) WHERE ${jobKey}`, [...args(job), JSON.stringify(next.sources), JSON.stringify(next.versions)]);
      // The commit settles the answer. Whoever revokes, deletes or moves something either came first or waits for it.
      return { jobId, lease: secret, provider: cli, prompt: next.prompt, maxOutputChars: next.maxOutput };
    }) ?? null;
  }

  /** The next text this device should write, or null. */
  async function claim(device: AuthorizedDevice, offered: readonly ReportProvider[]) {
    const owner = await deviceOwner(pool, device.deviceId);
    if (!owner) return null;
    const scope = extensionScopeKey(owner);
    await pool.query(`INSERT INTO public.report_generators (device_id,scope,providers,claimed_at) VALUES ($1,$2,$3,clock_timestamp())
      ON CONFLICT (device_id) DO UPDATE SET scope=excluded.scope,providers=excluded.providers,claimed_at=excluded.claimed_at`,
    [device.deviceId, scope, offered]);
    await lapse();
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await pool.query("SELECT 1 FROM public.report_runs WHERE device_id=$1 AND state='running'", [device.deviceId])).rowCount) return null;
      const taken = await take(device, scope, offered);
      if (!taken) return null;
      const { job, provider } = taken;
      try {
        const handed = await handOut(job, device, provider);
        if (handed && !("empty" in handed)) return handed;
      } catch (error) {
        // A second request of the same device won the lease in the meantime.
        const busy = (error as { code?: string }).code === "23505";
        await release(job, busy ? new Later(null) : error);
        if (busy || (error instanceof Later && error.reason === null)) return null;
      }
    }
    return null;
  }

  /** False once the run has ended, or its job, permission or device is gone. */
  async function heartbeat(device: AuthorizedDevice, id: string, secret: string) {
    const { rowCount } = await pool.query(`UPDATE public.report_runs r SET lease_until=least(clock_timestamp()+${leaseTime},deadline)
      FROM public.report_jobs j, public.client_extensions e
      WHERE r.id=$1 AND r.device_id=$2 AND r.lease_digest=$3 AND r.state='running' AND r.lease_until > clock_timestamp()
        AND ${runOfJob} AND j.state='pending'
        AND (e.scope,e.client_id,e.extension_id,e.version)=(j.scope,j.client_id,j.extension_id,j.setting_version) AND e.enabled`,
    [id, device.deviceId, sha256(secret)]);
    return rowCount === 1;
  }

  /** Lets the extension finish a text whose sources were checked in this transaction. Null if it cannot. */
  async function finished(db: PoolClient, job: Job, body: string, context: FinishContext | null, basis: Basis, authorize: () => string[], projects: ReportPromptContext["projects"]) {
    const finish = providers.get(job.extensionId)?.reports.finish;
    // The server was replaced by one that finishes, or no longer finishes, texts written like this.
    if (!finish !== !context) return null;
    if (!finish || !context) return body;
    const parts = splitSections(body, context.order);
    if (!parts) return null;
    const bodies = new Map((await reportVersions(db, job, context.versions)).map(row => [row.period, row.body]));
    const reports = context.context.reports.map(report => ({ ...report, body: bodies.get(report.date)! }));
    // Nothing is awaited between this and the call.
    const granted = authorize();
    if (!basis.months.every(month => granted.includes(month))) return null;
    // Time registered since the prompt was written counts too. Its projects have no text yet.
    const written = new Set(parts.sections.map(section => section.projectId));
    const sections = [...parts.sections, ...projects.filter(project => !written.has(project.id)).map(project => ({ projectId: project.id, text: "" }))];
    return finishReport(finish, { ...context, context: { ...context.context, reports, projects } }, { ...parts, sections });
  }

  /** Keeps what a device returned. Nobody sees a final text before its sources were checked again. */
  async function result(device: AuthorizedDevice, id: string, secret: string, value: RunResult) {
    const digest = createHash("sha256").update(JSON.stringify("text" in value ? ["text", value.text] : ["error", value.error])).digest();
    const { rows: [found] } = await pool.query<JobRow & { final: boolean; max_output: number; answered: boolean; context: FinishContext | null; basis: Basis }>(
      `SELECT r.final,r.max_output,r.result_digest IS NOT NULL AS answered,r.context,r.basis,${jobColumns.split(",").map(c => "j." + c).join(",")}
      FROM public.report_runs r JOIN public.report_jobs j ON ${runOfJob} WHERE r.id=$1 AND r.device_id=$2 AND r.lease_digest=$3`,
    [id, device.deviceId, sha256(secret)]);
    if (!found) return false;
    const job = jobOf(found);
    const body = "text" in value && !found.answered ? readReport(value.text, found.max_output) : null;
    const written = "error" in value ? { body: null, error: value.error as string }
      : found.answered || (body !== null && (!found.context || splitSections(body, found.context.order))) ? { body, error: null } : { body: null, error: "invalidOutput" };
    const refusal = written.error !== null && ["notInstalled", "notSignedIn", "limitReached"].includes(written.error);
    // A failure only counts if the attempt was still worth finishing.
    const now = written.error !== null && !refusal ? await present(job) : null;
    let received = false;
    const accepted = await transaction(pool, async db => {
      await lockOwner(db, found.basis.owner);
      let enabled = true;
      try { await checkSetting(db, job); } catch (error) { if (!refused(error)) throw error; enabled = false; }
      const { rows: [current] } = await db.query<{ state: string }>(`SELECT state FROM public.report_jobs WHERE ${jobKey} FOR UPDATE`, args(job));
      if (await lockAuthorizedDevice(db, device) === undefined) return false;
      const { rows: [run] } = await db.query<{ state: string; live: boolean; step: string; step_digest: string; final: boolean; result_digest: Buffer | null }>(
        `SELECT state,lease_until > clock_timestamp() AS live,step,step_digest,final,result_digest FROM public.report_runs WHERE id=$1 FOR UPDATE`, [id]);
      if (run.result_digest) return run.result_digest.equals(digest);
      if (run.state !== "running" || !run.live || current.state !== "pending" || !enabled) return false;
      const { body, error } = written;
      if (error !== null && !refusal && await outdated(db, job, found.basis, now)) {
        await db.query("UPDATE public.report_runs SET error=$2,result_digest=$3 WHERE id=$1", [id, error, digest]);
        await rewrite(db, job);
        return true;
      }
      const state = error === null ? run.final ? "received" : "completed" : refusal ? "refused" : "failed";
      await db.query("UPDATE public.report_runs SET state=$2,error=$3,result_digest=$4,output=$5,context=CASE WHEN $2='received' THEN context END WHERE id=$1",
        [id, state, error, digest, state === "received" ? body : null]);
      if (state === "completed") {
        await db.query(`INSERT INTO public.report_summaries (scope,client_id,extension_id,prompt_digest,body) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (scope,client_id,extension_id,prompt_digest) DO UPDATE SET body=excluded.body,created_at=excluded.created_at`,
        [job.scope, job.clientId, job.extensionId, run.step_digest, body]);
      } else if (error !== null) await afterFailure(db, job, run.step, error, state === "refused" ? "refused" : "failed");
      received = state === "received";
      if (error === null) await db.query(`UPDATE public.report_jobs SET attempts=0,${again} WHERE ${jobKey}`, args(job));
      return true;
    });
    if (received) void finishReceived().catch(() => {});
    return accepted ?? false;
  }

  /** Turns received texts into drafts, in turn. Any server can do it, also after a restart. */
  const finishReceived = lane(async () => {
    const row = await takeNext(pool, `j.method='ai' AND EXISTS (SELECT 1 FROM public.report_runs r WHERE ${runOfJob} AND r.state='received')`, []);
    if (!row) return false;
    const job = jobOf(row);
    try { await finish(job); } catch (error) { await release(job, error); }
    return true;
  });

  /** The record of a text whose time was taken anew when it was finished. */
  function withTime(basis: Basis, { projects, records }: RegisteredTime, routing: Routing): Basis {
    const known = new Set(basis.records.map(([key]) => key));
    return { ...basis, records: [...basis.records, ...records.filter(([key]) => !known.has(key))], hours: hoursOf(projects),
      work: projects.map(({ id, days }) => [id, days.map(day => day.date)]),
      projects: { ...basis.projects, ...Object.fromEntries(projects.map(({ id }) => [id, routing.projectVersions.get(id) ?? 0])) } };
  }

  /** One transaction: all locks, the time entries, the check, the extension, the draft. Nothing else is waited for. */
  async function finish(job: Job) {
    const { session, authorize, read, names, projectName } = await open(job);
    await transaction(pool, async db => {
      await lockOwner(db, session.scope);
      await checkSetting(db, job);
      if (!await holds(db, job)) return true;
      await lockPeriod(db, job);
      const { rows: [run] } = await db.query<{ id: string; device_id: string; step: string; output: string; basis: Basis; summary: KeptSources; provider: ReportProvider; context: FinishContext | null }>(
        `SELECT id,device_id,step,output,basis,summary,provider,context FROM public.report_runs
         WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='received' FOR UPDATE`, [job.scope, job.clientId, job.extensionId, job.id]);
      if (!run) {
        await db.query(`UPDATE public.report_jobs SET worker=NULL,worker_until=NULL WHERE ${jobKey}`, args(job));
        return true;
      }
      const { rowCount: replaced } = await db.query(`SELECT 1 FROM public.report_jobs j JOIN public.report_originals o
          ON (o.scope,o.client_id,o.extension_id,o.period)=(j.scope,j.client_id,j.extension_id,j.period)
        WHERE j.scope=$1 AND j.client_id=$2 AND j.extension_id=$3 AND j.period=$4 AND j.id=$5 AND j.origin='auto' LIMIT 1`, args(job));
      if (replaced) { await end(db, job, "failed", "superseded"); return true; }
      const { data, entries } = await read();
      const routing = await readRouting(db, session.scope, new Set(names.keys()));
      if (!await stillHolds(db, { target: job, basis: run.basis, routing, months: authorize(), entries, device: { id: run.device_id, run: run.id } })) { await rewrite(db, job); return true; }
      const time = timeNow(job, run.basis, session.timeZone, routing, data, projectName);
      const body = await finished(db, job, run.output, run.context, run.basis, authorize, time.projects);
      // Grants are code of the extension and have no lock. Ask once more after its other code has run.
      const granted = authorize();
      if (!run.basis.months.every(month => granted.includes(month))) { await rewrite(db, job); return true; }
      if (body === null) {
        await db.query("UPDATE public.report_runs SET state='failed',error='finishFailed',output=NULL,context=NULL WHERE id=$1", [run.id]);
        await afterFailure(db, job, run.step, "finishFailed", "failed");
        return true;
      }
      const { summary: sources, provider } = run;
      const basis = run.context ? withTime(run.basis, time, routing) : run.basis;
      await completeJob(db, job, job.id, { body, basis, provider, sources,
        included: sources.materials - sources.omitted + sources.entries + sources.reports,
        excluded: sources.omitted + sources.unused.reduce((sum, row) => sum + row.count, 0) });
      await db.query("UPDATE public.report_runs SET state='completed',output=NULL,context=NULL WHERE id=$1", [run.id]);
      return true;
    });
  }

  /** Jobs nobody could write within a week, and those that were interrupted by changes too often, such as deleted materials. */
  async function expire() {
    const { rows: restless } = await pool.query<JobRow>(`SELECT ${jobColumns} FROM public.report_jobs j WHERE state='pending' AND method='ai'
      AND (SELECT count(*) FROM public.report_runs r WHERE ${runOfJob} AND r.state='discarded') >= ${mostRewrites}`);
    for (const row of restless) await transaction(pool, async db => {
      const job = jobOf(row);
      const { rowCount } = await db.query(`SELECT 1 FROM public.report_jobs WHERE ${jobKey} AND state='pending' AND method='ai' FOR UPDATE`, args(job));
      if (rowCount) await end(db, job, "failed", "rewriteLimit");
      return true;
    });
    const { rows } = await pool.query<JobRow>(`SELECT ${jobColumns} FROM public.report_jobs j WHERE state='pending' AND (method='ai' OR attempts>0) AND ${workerFree}
      AND created_at <= clock_timestamp()-${longestWait}
      AND NOT EXISTS (SELECT 1 FROM public.report_runs r WHERE ${runOfJob} AND r.state='running')`);
    for (const row of rows) await transaction(pool, async db => {
      const job = jobOf(row);
      const { rowCount } = await db.query(`SELECT 1 FROM public.report_jobs WHERE ${jobKey} AND state='pending' FOR UPDATE`, args(job));
      if (rowCount) await end(db, job, "failed", "expired");
      return true;
    });
  }

  return { claim, heartbeat, result, lapse, finishReceived, expire };
}
