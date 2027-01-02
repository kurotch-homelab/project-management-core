import { createHash, randomBytes, randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import type { Pool, PoolClient } from "pg";
import { extensionScopeKey } from "../extensions/registry.ts";
import { lockAuthorizedDevice, sha256, type AuthorizedDevice } from "../sync/auth.ts";
import { transaction } from "../database/index.ts";
import { deviceOwner } from "./material-store.ts";
import { reportMonths } from "./materials.ts";
import { planNext, readableReports, reportVersions, timeNow, type KeptSources } from "./plan.ts";
import { completeJob, jobKey, lockPeriod, lockSetting, targetParams, type ReportProvider, type ReportTarget } from "./postgres.ts";
import { Away, connect, end, expire, ExtensionFailure, hold, lane, Later, Lost, mostRewrites, refused, release, renewRun, retryMs, rewrite, rewrites, settle, takeNext, targetOf, working,
  type Cause, type Ticket, type Versions } from "./queue.ts";
import { unknownProject, type ReportProviderEntry, type ReportSession } from "./routes.ts";
import { finishReport, readReport, splitSections, type FinishContext, type ReportVersion } from "./sections.ts";
import { currentEntries, readEntries } from "./entries.ts";
import { lockOwner, readRouting, stillHolds, type Basis, type Routing } from "./standing.ts";
import { hoursOf, type RegisteredTime } from "./time.ts";
import type { ReportPromptContext } from "./prompts.ts";

export type RunError = "notInstalled" | "notSignedIn" | "limitReached" | "timeout" | "failed";
export type RunResult = { text: string } | { error: RunError };

type Job = ReportTarget & { id: string; version: number; ticket: Ticket; passed: Set<Cause> };
const jobOf = (ticket: Ticket): Job => ({ ...targetOf(ticket), id: ticket.id, version: ticket.setting_version, ticket, passed: new Set() });
const args = (job: Job) => [...targetParams(job), job.id];
const runOfJob = "(r.scope,r.client_id,r.extension_id,r.job_id)=(j.scope,j.client_id,j.extension_id,j.id)";
const revoked = "EXISTS (SELECT 1 FROM public.report_runs r JOIN public.sync_devices d USING (device_id) WHERE r.id=j.worker AND d.revoked_at IS NOT NULL)";
// The device stops after 15 minutes. One more lets it report that.
const longestRun = "interval '16 minutes'";

export function reportGeneration(pool: Pool, providers: ReadonlyMap<string, ReportProviderEntry>, versions: Versions, resolve: () => Promise<ReportSession>, firstRetryMs = retryMs) {
  /** A job whose connection is not the selected one waits. One that lost its permission ends. */
  async function open(job: Job) {
    const provider = providers.get(job.extensionId);
    if (!provider) throw new Later("sourceUnavailable");
    const session = await connect(pool, versions, job.scope, resolve, owner => extensionScopeKey(owner.scope), firstRetryMs);
    /**
     * The time entries as they are now. Called once per transaction, with all locks held, so that every change made here
     * is either seen or has to wait. What changes in the other service meanwhile cannot be seen.
     */
    async function read() {
      const data = await readEntries(provider!.source, provider!.reports.read?.bind(provider!.reports), session, job.period, early, job.passed);
      return { data, entries: currentEntries(data, session.scope, job.clientId, session.timeZone) };
    }
    /** The months granted now. */
    function authorize() {
      try { session.check(); } catch { throw new Later("connectionChanged"); }
      const months = reportMonths(provider!.reports, session.scope, job.clientId);
      job.passed.add("extension");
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

  /** What is needed to tell whether an attempt was still about the client. Null if that cannot be read now. */
  const present = (job: Job) => open(job).catch(() => null);

  /** An attempt whose sources have changed says nothing about the writer. The caller holds all locks. */
  async function outdated(db: PoolClient, job: Job, basis: Basis, now: Awaited<ReturnType<typeof present>>) {
    if (!now) return true;
    try {
      const { entries } = await now.read();
      return !await stillHolds(db, { target: job, basis, routing: await readRouting(db, now.session.scope), months: now.authorize(), entries });
    } catch (error) {
      // Nobody can tell then. Writing it again finds out what is wrong, and for whom.
      if (refused(error) || error instanceof Later || error instanceof ExtensionFailure) return true;
      throw error;
    }
  }

  /** Another device or CLI that has asked for work lately and has not refused this job. */
  const alternative = async (db: PoolClient, job: Job) => (await db.query(`
    SELECT 1 FROM public.report_generators g JOIN public.sync_devices d USING (device_id), unnest(g.providers) AS offered(provider)
    WHERE g.scope=$1 AND g.claimed_at > public.report_clock()-interval '24 hours'
      AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at > public.report_clock())
      AND NOT EXISTS (SELECT 1 FROM public.report_runs r WHERE r.scope=$1 AND r.client_id=$2 AND r.extension_id=$3 AND r.job_id=$4
        AND r.state='refused' AND (r.device_id,r.provider)=(g.device_id,offered.provider)) LIMIT 1`,
  [job.scope, job.clientId, job.extensionId, job.id])).rowCount === 1;

  /** Decides about a job after one of its runs ended without a text. The caller holds the job. */
  async function afterFailure(db: PoolClient, job: Job, step: string, error: string, kind: "refused" | "failed" | "lapsed") {
    if (kind === "refused") {
      if (!await alternative(db, job)) return end(db, job.ticket, { to: "failed", reason: error });
    } else {
      const { rows: [{ count }] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.report_runs
        WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND step=$5 AND state IN ('failed','lapsed')`,
      [job.scope, job.clientId, job.extensionId, job.id, step]);
      if (count >= 2) return end(db, job.ticket, { to: "failed", reason: error });
    }
    await settle(db, job.ticket, { to: "again", reason: error });
  }

  /** Gives back the jobs of devices that stopped extending their lease, or that the owner does not trust any more. */
  async function lapse() {
    for (const condition of ["NOT (j.worker IS NOT NULL AND j.worker_until > at.now)", revoked]) for (;;) {
      const ticket = await takeNext(pool, versions, `j.stage='write' AND ${condition}`, [], { ready: false, free: false });
      if (!ticket) break;
      const job = jobOf(ticket);
      await working(pool, ticket, async () => {
        const { rows: [run] } = await pool.query<{ id: string; step: string; basis: Basis; withdrawn: boolean }>(`SELECT r.id,r.step,r.basis,d.revoked_at IS NOT NULL AS withdrawn
          FROM public.report_runs r LEFT JOIN public.sync_devices d USING (device_id) WHERE r.scope=$1 AND r.client_id=$2 AND r.extension_id=$3 AND r.job_id=$4 AND r.state='running'`,
        [job.scope, job.clientId, job.extensionId, job.id]);
        const now = run && !run.withdrawn ? await present(job) : null;
        await transaction(pool, async db => {
          if (run) await lockOwner(db, run.basis.owner);
          if (!await hold(db, ticket)) throw new Lost();
          // Neither a withdrawn device nor an outdated attempt is a failure of the job.
          if (!run || run.withdrawn || await outdated(db, job, run.basis, now)) { await rewrite(db, ticket); return true; }
          await db.query("UPDATE public.report_runs SET state='lapsed',error='interrupted',context=NULL WHERE id=$1", [run.id]);
          await afterFailure(db, job, run.step, "interrupted", "lapsed");
          return true;
        });
      });
    }
  }

  /** The job whose turn it is among those this device can still try with one of its programs. */
  async function take(device: AuthorizedDevice, scope: string, offered: readonly ReportProvider[]) {
    const ticket = await takeNext(pool, versions, `j.state='pending' AND j.method='ai' AND j.stage='prepare' AND j.scope=$3
      AND EXISTS (SELECT 1 FROM unnest($5::text[]) AS mine(provider) WHERE NOT EXISTS (SELECT 1 FROM public.report_runs r
        WHERE ${runOfJob} AND r.state='refused' AND r.device_id=$4 AND r.provider=mine.provider))
      -- An automatic monthly report reads the daily ones started with it.
      AND NOT (j.origin='auto' AND length(j.period)=7 AND EXISTS (SELECT 1 FROM public.report_jobs d
        WHERE (d.scope,d.client_id,d.extension_id)=(j.scope,j.client_id,j.extension_id) AND d.state='pending' AND d.method='ai'
          AND d.origin='auto' AND length(d.period)=10 AND left(d.period,7)=j.period))`, [scope, device.deviceId, offered]);
    if (!ticket) return null;
    const job = jobOf(ticket);
    return working(pool, ticket, async () => {
      const { rows: tried } = await pool.query<{ provider: ReportProvider }>(`SELECT DISTINCT provider FROM public.report_runs
        WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='refused' AND device_id=$5`, [job.scope, job.clientId, job.extensionId, job.id, device.deviceId]);
      const { rows: [preference] } = await pool.query<{ provider: ReportProvider }>("SELECT provider FROM public.report_preferences WHERE scope=$1", [scope]);
      const able = offered.filter(name => !tried.some(row => row.provider === name));
      // The last of them has just refused it in another request of this device.
      if (!able.length) { await settle(pool, ticket, { to: "return" }); return undefined; }
      return { job, provider: able.find(name => name === (preference?.provider ?? "claude")) ?? able[0] };
    });
  }

  /**
   * Chooses what belongs to the client, writes the prompt and hands it out in one transaction. The owner's choices
   * cannot change between the selection and the lease. Fails without the ticket.
   */
  async function handOut(job: Job, device: AuthorizedDevice, cli: ReportProvider) {
    const { provider, session, authorize, read, names, projectName } = await open(job);
    const secret = randomBytes(32).toString("base64url");
    const jobId = randomUUID();
    return await transaction(pool, async db => {
      await lockOwner(db, session.scope);
      await checkSetting(db, job);
      if (!await hold(db, job.ticket)) throw new Lost();
      await lockPeriod(db, job);
      if (await lockAuthorizedDevice(db, device) === undefined) throw new Later(null);
      if (await rewrites(db, job.ticket) >= mostRewrites) { await end(db, job.ticket, { to: "failed", reason: "rewriteLimit" }); return { empty: true as const }; }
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
        await end(db, job.ticket, { to: "failed", reason: "noMaterials", summary: next.sources });
        return { empty: true as const };
      }
      // The extension can have taken its time over the format. Only its own grants and the clock can have moved.
      await confirm(next.basis);
      await db.query(`INSERT INTO public.report_runs (id,scope,client_id,extension_id,job_id,device_id,provider,step,step_digest,final,
          max_output,basis,summary,lease_digest,context,deadline)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,public.report_clock()+${longestRun})`,
      [jobId, job.scope, job.clientId, job.extensionId, job.id, device.deviceId, cli, next.step, next.digest, next.final,
        next.maxOutput, JSON.stringify(next.basis), JSON.stringify(next.sources), sha256(secret),
        next.finish ? JSON.stringify(next.finish) : null]);
      await settle(db, job.ticket, { to: "write", run: jobId, summary: next.sources, versions: next.versions });
      // The commit settles the answer. Whoever revokes, deletes or moves something either came first or waits for it.
      return { jobId, lease: secret, provider: cli, prompt: next.prompt, maxOutputChars: next.maxOutput };
    });
  }

  /** The next text this device should write, or null. */
  async function claim(device: AuthorizedDevice, offered: readonly ReportProvider[]) {
    const owner = await deviceOwner(pool, device.deviceId);
    if (!owner) return null;
    const scope = extensionScopeKey(owner);
    await pool.query(`INSERT INTO public.report_generators (device_id,scope,providers,claimed_at) VALUES ($1,$2,$3,public.report_clock())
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
        if (!("empty" in handed)) return handed;
      } catch (error) {
        // A second request of the same device won the lease in the meantime.
        const busy = (error as { code?: string }).code === "23505";
        await release(pool, job.ticket, busy ? new Later(null) : error, job.passed, firstRetryMs);
        if (busy || error instanceof Away || (error instanceof Later && error.reason === null)) return null;
      }
    }
    return null;
  }

  /** False once the run has ended, or its job, permission or device is gone. */
  const heartbeat = (device: AuthorizedDevice, id: string, secret: string) => renewRun(pool, id, device.deviceId, sha256(secret));

  /** Lets the extension finish a text whose sources were checked in this transaction. `outdated` if it was written from a report that cannot be read any more. */
  async function finished(db: PoolClient, job: Job, body: string, context: FinishContext | null, basis: Basis, authorize: () => string[], projects: ReportPromptContext["projects"]): Promise<{ body: string } | "failed" | "outdated"> {
    const adapter = providers.get(job.extensionId)?.reports, finish = adapter?.finish;
    // The server was replaced by one that finishes, or no longer finishes, texts written like this.
    if (!finish !== !context) return "failed";
    if (!finish || !context) return { body };
    const parts = splitSections(body, context.order);
    if (!parts) return "failed";
    const bodies = new Map(readableReports(await reportVersions(db, job, context.versions), adapter?.split).map(row => [row.period, row.body]));
    const reports = context.context.reports.flatMap(report => { const body = bodies.get(report.date); return body === undefined ? [] : [{ ...report, body }]; });
    if (reports.length !== context.context.reports.length) return "outdated";
    // Nothing is awaited between this and the call.
    const granted = authorize();
    if (!basis.months.every(month => granted.includes(month))) return "failed";
    // Time registered since the prompt was written counts too. Its projects have no text yet.
    const written = new Set(parts.sections.map(section => section.projectId));
    const sections = [...parts.sections, ...projects.filter(project => !written.has(project.id)).map(project => ({ projectId: project.id, text: "" }))];
    const text = finishReport(finish, { ...context, context: { ...context.context, reports, projects } }, { ...parts, sections });
    return text === null ? "failed" : { body: text };
  }

  /** Keeps what a device returned. Nobody sees a final text before its sources were checked again. */
  async function result(device: AuthorizedDevice, id: string, secret: string, value: RunResult) {
    const digest = createHash("sha256").update(JSON.stringify("text" in value ? ["text", value.text] : ["error", value.error])).digest();
    const { rows: [found] } = await pool.query<Ticket & { final: boolean; max_output: number; answered: boolean; context: FinishContext | null; basis: Basis }>(
      `SELECT r.final,r.max_output,r.result_digest IS NOT NULL AS answered,r.context,r.basis,
        j.scope,j.client_id,j.extension_id,j.id,j.period,j.setting_version,j.state,j.method,j.stage,r.id AS worker,'' AS mark
      FROM public.report_runs r JOIN public.report_jobs j ON ${runOfJob} WHERE r.id=$1 AND r.device_id=$2 AND r.lease_digest=$3`,
    [id, device.deviceId, sha256(secret)]);
    if (!found) return false;
    // While it writes, the run itself is the ticket.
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
      const holds = await hold(db, job.ticket);
      if (await lockAuthorizedDevice(db, device) === undefined) return false;
      const { rows: [run] } = await db.query<{ step: string; step_digest: string; final: boolean; result_digest: Buffer | null }>(
        "SELECT step,step_digest,final,result_digest FROM public.report_runs WHERE id=$1 FOR UPDATE", [id]);
      if (run.result_digest) return run.result_digest.equals(digest);
      if (!holds || !enabled) return false;
      const { body, error } = written;
      if (error !== null && !refusal && await outdated(db, job, found.basis, now)) {
        await db.query("UPDATE public.report_runs SET error=$2,result_digest=$3 WHERE id=$1", [id, error, digest]);
        await rewrite(db, job.ticket);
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
      if (received) await settle(db, job.ticket, { to: "save" });
      else if (error === null) await settle(db, job.ticket, { to: "again", reason: null });
      return true;
    });
    if (received) void finishReceived().catch(() => {});
    return accepted;
  }

  /** Turns received texts into drafts, in turn. Any server can do it, also after a restart. */
  const finishReceived = lane(async () => {
    const ticket = await takeNext(pool, versions, "j.state='pending' AND j.stage='save'", []);
    if (!ticket) return false;
    const job = jobOf(ticket);
    try { await finish(job); } catch (error) { await release(pool, ticket, error, job.passed, firstRetryMs); }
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
      if (!await hold(db, job.ticket)) throw new Lost();
      await lockPeriod(db, job);
      const { rows: [run] } = await db.query<{ id: string; device_id: string; step: string; output: string; basis: Basis; summary: KeptSources; provider: ReportProvider; context: FinishContext | null }>(
        `SELECT id,device_id,step,output,basis,summary,provider,context FROM public.report_runs
         WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='received' FOR UPDATE`, [job.scope, job.clientId, job.extensionId, job.id]);
      if (!run) { await rewrite(db, job.ticket); return true; }
      const { rowCount: replaced } = await db.query(`SELECT 1 FROM public.report_jobs j JOIN public.report_originals o
          ON (o.scope,o.client_id,o.extension_id,o.period)=(j.scope,j.client_id,j.extension_id,j.period)
        WHERE j.scope=$1 AND j.client_id=$2 AND j.extension_id=$3 AND j.period=$4 AND j.id=$5 AND j.origin='auto' LIMIT 1`, args(job));
      if (replaced) { await end(db, job.ticket, { to: "failed", reason: "superseded" }); return true; }
      const { data, entries } = await read();
      const routing = await readRouting(db, session.scope, new Set(names.keys()));
      if (!await stillHolds(db, { target: job, basis: run.basis, routing, months: authorize(), entries, device: { id: run.device_id, run: run.id } })) { await rewrite(db, job.ticket); return true; }
      const time = timeNow(job, run.basis, session.timeZone, routing, data, projectName);
      const text = await finished(db, job, run.output, run.context, run.basis, authorize, time.projects);
      // Grants are code of the extension and have no lock. Ask once more after its other code has run.
      const granted = authorize();
      if (!run.basis.months.every(month => granted.includes(month)) || text === "outdated") { await rewrite(db, job.ticket); return true; }
      if (text === "failed") {
        await db.query("UPDATE public.report_runs SET state='failed',error='finishFailed',output=NULL,context=NULL WHERE id=$1", [run.id]);
        await afterFailure(db, job, run.step, "finishFailed", "failed");
        return true;
      }
      const { summary: sources, provider } = run;
      const basis = run.context ? withTime(run.basis, time, routing) : run.basis;
      await db.query("UPDATE public.report_runs SET state='completed',output=NULL,context=NULL WHERE id=$1", [run.id]);
      await completeJob(db, job.ticket, { body: text.body, basis, provider, sources,
        included: sources.materials - sources.omitted + sources.entries + sources.reports,
        excluded: sources.omitted + sources.unused.reduce((sum, row) => sum + row.count, 0) });
      return true;
    });
  }

  return { claim, heartbeat, result, lapse, finishReceived, expire: () => expire(pool, versions) };
}
