import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HTTPException } from "hono/http-exception";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../database/index.ts";
import type { ReportConfiguration } from "./materials.ts";
import type { Basis } from "./standing.ts";
import type { KeptSources } from "./plan.ts";
import type { ReportMethod, ReportProvider, ReportTarget } from "./postgres.ts";
import type { ReportVersion } from "./sections.ts";
import { createHash } from "node:crypto";

/*
 * The only code that changes a job. Bullets, drafts by devices, texts that came back and automatic drafts all keep to
 * three rules:
 *
 * 1. Whoever works on a job holds a ticket. Taking a job gives a new one, and every change is one statement that asks for
 *    the ticket of the row as it is then. What comes too late, or from a server that was replaced, changes nothing.
 * 2. The database tells the time, by `report_clock`.
 * 3. A row says when its turn is, and the one that has been due longest goes first. What failed gets a later turn, so it
 *    is behind everything that is due by then. Failures are counted for each cause by itself.
 */

type Db = Pool | PoolClient;
const clock = "public.report_clock()";
/** How long a server may be silent before another one takes over, and a device. */
const serverLease = "interval '2 minutes'";
const deviceLease = "interval '3 minutes'";
// The device stops after 15 minutes. One more lets it report that.
const longestRun = "interval '16 minutes'";
export const retryMs = 30_000;
/** Nothing waits longer than this to be written, or to be saved. */
const longestWait = "interval '7 days'";
/** Attempts that came to nothing because something changed, whatever it was. They are not failures, but they end somewhere. */
export const mostRewrites = 10;
/** After this many failures in a row, over about half an hour, an extension is taken to be broken. */
export const mostExtensionFaults = 6;

/** What can fail, each for reasons of its own. */
export type Cause = "source" | "extensionRead" | "extension" | "server";

const key = ["scope", "client_id", "extension_id", "id"] as const;
const columns = [...key, "period", "setting_version", "state", "method", "stage", "worker"] as const;

/** A job with the right to change it. */
export interface Ticket {
  scope: string; client_id: string; extension_id: string; id: string; period: string; setting_version: number;
  state: "planned" | "pending"; method: ReportMethod; stage: "prepare" | "write" | "save"; worker: string;
  /** The version of the extension, and of the setting of an automatic draft, when it was taken. */
  mark: string;
}
export const targetOf = (ticket: Ticket): ReportTarget =>
  ({ scope: ticket.scope, clientId: ticket.client_id, extensionId: ticket.extension_id, period: ticket.period });

/** The ticket is no longer valid. The job belongs to someone else, or has ended. */
export class Lost extends Error {}

/** What this server can do: the versions of its installed extensions. A job that one of them cannot do waits for another. */
export type Versions = ReadonlyMap<string, string>;
/** Owners whose connection is not the one selected on this server, and when to look again. That says nothing about other servers. */
interface Elsewhere { attempts: number; until: number }
const elsewhere = new WeakMap<Versions, Map<string, Elsewhere>>();
const elsewhereOf = (versions: Versions) => { const known = elsewhere.get(versions) ?? new Map<string, Elsewhere>(); elsewhere.set(versions, known); return known; };
/** Elapsed time only. What is due is told by the database. */
const notHere = (versions: Versions) => [...elsewhereOf(versions)].filter(([, { until }]) => performance.now() < until).map(([scope]) => scope);
export function extensionVersion(reports: ReportConfiguration) {
  const { version, months, read, generate, prompt, finish } = reports;
  return version ?? createHash("sha256").update([months, read, generate, prompt, finish].map(String).join("\n")).digest("hex").slice(0, 16);
}

const live = (now: string) => `j.worker IS NOT NULL AND j.worker_until > ${now}`;
/** `$2` holds what this server can do. */
const mark = `coalesce($2::jsonb->'versions'->>j.extension_id,'')||CASE WHEN j.state='planned' THEN '#'||coalesce((SELECT e.version::text FROM public.client_extensions e
  WHERE (e.scope,e.client_id,e.extension_id)=(j.scope,j.client_id,j.extension_id)),'') ELSE '' END`;
export const haltedNow = `(${mark}) = ANY(j.halted)`;
export const markValue = (versions: Versions) => JSON.stringify({ versions: Object.fromEntries(versions), elsewhere: notHere(versions) });
const samePlace = (a: string, b: string) => key.map(column => `${a}.${column}=${b}.${column}`).join(" AND ");

/**
 * Takes the job whose turn it is among those that meet the condition. Its parameters start at $3, and `at.now` is the
 * time. Whether the job is free is read from its own row, which is locked then, so two servers never take the same one.
 * `ready` also asks for its turn, for an extension that can do it, and for a connection that is not known to be away.
 */
export async function takeNext(pool: Pool, versions: Versions, condition: string, values: readonly unknown[], { ready = true, free = true } = {}): Promise<Ticket | undefined> {
  const ticket = randomUUID();
  const { rows } = await pool.query<Ticket>(`WITH at AS MATERIALIZED (SELECT ${clock} AS now), turn AS MATERIALIZED (
      SELECT ${key.map(column => "j." + column).join(",")},${mark} AS mark FROM public.report_jobs j, at
      WHERE j.state IN ('planned','pending') AND $2::jsonb IS NOT NULL ${free ? `AND NOT (${live("at.now")})` : ""} AND (${condition})
      ${ready ? `AND j.next_attempt_at <= at.now AND $2::jsonb->'versions' ? j.extension_id AND NOT $2::jsonb->'elsewhere' ? j.scope AND NOT ${haltedNow}
        AND NOT EXISTS (SELECT 1 FROM public.report_outages o WHERE o.scope=j.scope AND (o.next_attempt_at > at.now OR o.worker_until > at.now))` : ""}
      ORDER BY j.next_attempt_at,j.created_at,length(j.period) DESC,j.period,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
    UPDATE public.report_jobs j SET worker=$1,worker_until=at.now+${serverLease} FROM turn, at WHERE ${samePlace("j", "turn")}
    RETURNING ${columns.map(column => "j." + column).join(",")},turn.mark`, [ticket, markValue(versions), ...values]).catch(error => {
    // If only the answer was lost, the job has been taken all the same, and nobody but this server knows the ticket.
    void giveBack(() => pool.query("UPDATE public.report_jobs j SET worker=NULL,worker_until=NULL WHERE j.worker=$1", [ticket])).catch(() => {});
    throw error;
  });
  return rows[0];
}

/** For a decision of the owner: takes the jobs from whoever has them. Parameters start at $1. */
export async function seize(db: PoolClient, condition: string, values: readonly unknown[]): Promise<Ticket[]> {
  const { rows } = await db.query<Ticket>(`WITH at AS MATERIALIZED (SELECT ${clock} AS now), chosen AS MATERIALIZED (
      SELECT ${key.map(column => "j." + column).join(",")} FROM public.report_jobs j WHERE j.state IN ('planned','pending') AND (${condition})
      ORDER BY ${key.map(column => "j." + column).join(",")} FOR UPDATE)
    UPDATE public.report_jobs j SET worker=gen_random_uuid(),worker_until=at.now+${serverLease} FROM chosen, at WHERE ${samePlace("j", "chosen")}
    RETURNING ${columns.map(column => "j." + column).join(",")},'' AS mark`, [...values]);
  return rows;
}

const held = `${key.map((column, index) => `j.${column}=$${index + 1}`).join(" AND ")} AND j.worker=$5 AND j.worker_until > ${clock} AND j.state IN ('planned','pending')`;
const ticketValues = (ticket: Pick<Ticket, typeof key[number] | "worker">) => [...key.map(column => ticket[column]), ticket.worker];

/** Locks the row for the rest of the transaction, if the ticket is still valid. */
export async function hold(db: PoolClient, ticket: Pick<Ticket, typeof key[number] | "worker">) {
  return (await db.query(`SELECT 1 FROM public.report_jobs j WHERE ${held} FOR UPDATE`, ticketValues(ticket))).rowCount === 1;
}

export const renew = async (db: Db, ticket: Ticket) =>
  (await db.query(`UPDATE public.report_jobs j SET worker_until=${clock}+${serverLease} WHERE ${held}`, ticketValues(ticket))).rowCount === 1;

/** The same for the device whose run holds the job, up to the end of the run. */
export async function renewRun(db: Db, run: string, device: string, leaseDigest: Buffer) {
  const { rowCount } = await db.query(`UPDATE public.report_jobs j SET worker_until=least(${clock}+${deviceLease},r.deadline)
    FROM public.report_runs r, public.client_extensions e
    WHERE r.id=$1 AND r.device_id=$2 AND r.lease_digest=$3 AND r.state='running' AND j.worker=r.id AND j.stage='write' AND j.state='pending'
      AND j.worker_until > ${clock} AND (e.scope,e.client_id,e.extension_id,e.version)=(j.scope,j.client_id,j.extension_id,j.setting_version) AND e.enabled`,
  [run, device, leaseDigest]);
  return rowCount === 1;
}

/** Whatever a device is doing for it then is of no use. Without a reason the job keeps the one it has. */
type Ending = { to: "failed" | "denied"; reason?: string | null; summary?: KeptSources } | { to: "bullets"; version: number };
/** What becomes of a job. */
export type Next =
  | { to: "completed"; basis?: Basis; summary?: KeptSources; provider?: ReportProvider }
  | Ending | { to: "skipped"; reason?: null }
  /** Written by a device, whose run is the next ticket. */
  | { to: "write"; run: string; summary: KeptSources; versions: readonly ReportVersion[] }
  /** The text is there. */
  | { to: "save" }
  /** Goes on at once behind those that are due. */
  | { to: "again"; reason: string | null }
  /** Nothing has happened: it keeps its turn. */
  | { to: "return" }
  /** Not ready yet, which is no failure. */
  | { to: "wait"; ms: number }
  | { to: "start"; version: number; at: string }
  | { to: "fault"; cause: Cause; reason: string; /** It will come back every time. */ lasting: boolean; /** What worked in this turn. */ passed: readonly Cause[]; firstMs: number };

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);

/** The one place that writes what became of a job. Throws `Lost` without the ticket, which also undoes the rest of the transaction. */
export async function settle(db: Db, ticket: Ticket, next: Next): Promise<void> {
  const values: unknown[] = ticketValues(ticket);
  const value = (item: unknown) => "$" + values.push(item);
  const set = next.to === "write" ? [] : ["worker=NULL", "worker_until=NULL"];
  const fresh = ["attempts=0", "faults='{}'", "reason=NULL"];
  switch (next.to) {
    case "completed":
      set.push("state='completed'", ...fresh, `basis=${value(json(next.basis))}`, `summary=${value(json(next.summary))}`, `provider=${value(next.provider ?? null)}`);
      break;
    case "failed": case "denied": case "skipped":
      set.push(`state='${next.to}'`);
      if (next.reason !== undefined) set.push(`reason=${value(next.reason)}`);
      if ("summary" in next && next.summary) set.push(`summary=${value(json(next.summary))}`);
      break;
    case "write":
      set.push("stage='write'", ...fresh, `worker=${value(next.run)}`, `worker_until=${clock}+${deviceLease}`, `summary=${value(json(next.summary))}`,
        `report_versions=coalesce(report_versions,${value(json(next.versions))})`);
      break;
    case "save": set.push("stage='save'", ...fresh, `next_attempt_at=${clock}`, `waiting_since=${clock}`); break;
    case "again": set.push("stage='prepare'", `reason=${value(next.reason)}`, `next_attempt_at=${clock}`); break;
    case "return": break;
    case "wait": set.push("reason=NULL", `next_attempt_at=${clock}+${value(next.ms)}*interval '1 millisecond'`); break;
    case "start": set.push("state='pending'", ...fresh, "halted='{}'", `setting_version=${value(next.version)}`, `started_at=${value(next.at)}::timestamptz`, `next_attempt_at=${clock}`, `waiting_since=${clock}`); break;
    case "bullets":
      set.push("method='bullets'", "origin='owner'", "stage='prepare'", ...fresh, "summary=NULL", `setting_version=${value(next.version)}`, `next_attempt_at=${clock}+${ownTurn}`, `waiting_since=${clock}`);
      break;
    case "fault": {
      const cause = value(next.cause), count = `(coalesce((faults->>${cause}::text)::int,0)+1)`;
      const ends = next.lasting ? "true" : next.cause === "extension" || next.cause === "extensionRead" ? `${count} >= ${mostExtensionFaults}` : "false";
      set.push(`reason=${value(next.reason)}`, "attempts=attempts+1",
        `next_attempt_at=${clock}+least(interval '1 hour',${value(Math.round(next.firstMs))}*power(2,least(attempts,16))*interval '1 millisecond')`,
        `faults=(faults-${value(next.passed.filter(cause => cause !== next.cause))}::text[])||jsonb_build_object(${cause}::text,CASE WHEN ${ends} THEN 0 ELSE ${count} END)`,
        `halted=CASE WHEN ${ends} THEN array_append(halted,${value(ticket.mark)}) ELSE halted END`);
    }
  }
  const { rowCount } = await db.query(`UPDATE public.report_jobs j SET ${set.join(",")} WHERE ${held}`, values);
  if (rowCount !== 1) throw new Lost();
}

/** Withdraws what devices are writing or have written for the job. */
const discardRuns = (db: PoolClient, ticket: Ticket) => db.query(`UPDATE public.report_runs SET state='discarded',output=NULL,context=NULL
  WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state IN ('running','received')`, key.map(column => ticket[column]));

/** Ends it together with its runs. */
export async function end(db: PoolClient, ticket: Ticket, next: Ending) {
  await settle(db, ticket, next);
  await discardRuns(db, ticket);
}

export const rewrites = async (db: PoolClient, ticket: Ticket) => (await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM public.report_runs
  WHERE scope=$1 AND client_id=$2 AND extension_id=$3 AND job_id=$4 AND state='discarded'`, key.map(column => ticket[column]))).rows[0].count;

/** Writes it again from what there is now, unless that has happened too often. */
export async function rewrite(db: PoolClient, ticket: Ticket) {
  await discardRuns(db, ticket);
  await settle(db, ticket, await rewrites(db, ticket) >= mostRewrites ? { to: "failed", reason: "rewriteLimit" } : { to: "again", reason: "changed" });
}

/** Ends the jobs nobody could do within a week. Free is asked in the same statement, so a device that has just come first keeps its job. */
export async function expire(pool: Pool, versions: Versions) {
  for (;;) {
    const ticket = await takeNext(pool, versions, `j.state='pending' AND j.stage<>'write' AND (j.method='ai' OR j.attempts>0) AND j.waiting_since <= at.now-${longestWait}`, [], { ready: false });
    if (!ticket) return;
    await working(pool, ticket, () => transaction(pool, db => end(db, ticket, { to: "failed", reason: "expired" })));
  }
}

/** The session that asks for bullets works on them at once. Their turn in the queue is for the case that it does not. */
const ownTurn = "interval '2 minutes'";

/** A request of the owner. False if it is there already. */
export async function request(db: PoolClient, { scope, clientId, extensionId, period }: ReportTarget, id: string, version: number, method: ReportMethod) {
  const { rowCount } = await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version,method,next_attempt_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,${clock}+CASE WHEN $7='bullets' THEN ${ownTurn} ELSE interval '0' END) ON CONFLICT DO NOTHING`, [scope, clientId, extensionId, period, id, version, method]);
  return rowCount === 1;
}

/** One row for each period that `due` selects as scope, client_id, extension_id, period, version and now. */
export async function plan(db: Db, due: string, values: readonly unknown[]) {
  await db.query(`INSERT INTO public.report_jobs (scope,client_id,extension_id,period,id,setting_version,method,origin,state,planned_at,created_at,next_attempt_at)
    SELECT due.scope,due.client_id,due.extension_id,due.period,gen_random_uuid(),due.version,'ai','auto','planned',due.now,due.now,due.now FROM (${due}) due
    ON CONFLICT (scope,client_id,extension_id,period) WHERE planned_at IS NOT NULL DO NOTHING`, [...values]);
}

/** Works through a queue one by one. A call during that time makes sure it looks once more before it stops. */
export function lane(next: () => Promise<boolean>) {
  let running: Promise<void> | null = null, more = false;
  return () => {
    more = true;
    return running ??= (async () => {
      try {
        while (more) { more = false; while (await next()) { /* The next one. */ } }
      } finally { running = null; }
    })();
  };
}

/**
 * Gives a job back. If the database is away just then, this goes on in the background, so that the job does not stay with
 * this server after the database has come back. After two minutes the ticket has ended by itself.
 */
async function giveBack(write: () => Promise<unknown>, firstMs = 1000) {
  try { await write(); } catch (error) {
    if (error instanceof Lost) return;
    void (async () => {
      const until = performance.now() + 120_000;
      for (let wait = Math.min(firstMs, 1000); performance.now() < until; wait = Math.min(2 * wait, 10_000)) {
        await delay(wait, undefined, { ref: false });
        try { await write(); return; } catch (error) { if (error instanceof Lost) return; }
      }
    })();
    throw error;
  }
}

/** Work that says itself what becomes of the job. If it stops early, the job keeps its turn and is free again at once. */
export async function working<T>(pool: Pool, ticket: Ticket, work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); } catch (error) {
    if (error instanceof Lost) return undefined;
    await giveBack(() => settle(pool, ticket, { to: "return" })).catch(() => {});
    throw error;
  }
}

/** Not possible at the moment. That is no failure of the job: it waits for its next turn. */
export class Later extends Error {
  readonly reason: string | null;
  constructor(reason: string | null) { super(reason ?? undefined); this.reason = reason; }
}
/** The connection is known to be away, or is not the one of this server. The job has not been tried. */
export class Away extends Later {}

/** Code of an extension failed. Waiting only helps if it was reading something that can recover. */
export class ExtensionFailure extends Error {
  readonly reason: "extensionFailed" | "extensionReadFailed";
  readonly lasting: boolean;
  constructor(reason: "extensionFailed" | "extensionReadFailed", lasting: boolean) { super(reason); this.reason = reason; this.lasting = lasting; }
}

/** Runs code of an extension that depends on nothing outside. An error there comes back every time. */
export function extensionCode<T>(run: () => T): T {
  const failed = (error: unknown): never => { throw error instanceof HTTPException || error instanceof Later ? error : new ExtensionFailure("extensionFailed", true); };
  try {
    const value = run();
    return value instanceof Promise ? value.catch(failed) as T : value;
  } catch (error) { return failed(error); }
}

export const refused = (error: unknown) => error instanceof HTTPException && [401, 403, 404, 409].includes(error.status);

/** What becomes of a job after an error, the same for every kind. */
export function afterError(error: unknown, passed: ReadonlySet<Cause>, firstMs: number): Next {
  const fault = (cause: Cause, reason: string, lasting = false): Next => ({ to: "fault", cause, reason, lasting, passed: [...passed], firstMs });
  if (refused(error)) return { to: "denied", reason: null };
  if (error instanceof Away || (error instanceof Later && error.reason === "connectionChanged")) return { to: "return" };
  if (error instanceof Later) return error.reason === null || error.reason === "changed" ? { to: "again", reason: error.reason } : fault("source", error.reason);
  if (error instanceof ExtensionFailure) return fault(error.reason === "extensionReadFailed" ? "extensionRead" : "extension", error.reason, error.lasting);
  // The rest is the database, a connection or this server. It says nothing about the job.
  return fault("server", "serverUnavailable");
}

/** Puts a job back after work on it stopped early. */
export function release(pool: Pool, ticket: Ticket, error: unknown, passed: ReadonlySet<Cause>, firstMs: number) {
  if (error instanceof Lost) return Promise.resolve();
  const next = ticket.state === "planned" && refused(error) ? { to: "wait" as const, ms: 10 * firstMs } : afterError(error, passed, firstMs);
  return giveBack(() => next.to === "denied" ? transaction(pool, db => end(db, ticket, { to: "denied", reason: null })) : settle(pool, ticket, next), firstMs);
}

/**
 * Resolves the session for work in the background. The connection and its catalog are the same for all jobs of an owner,
 * so a failure of the service is kept once for all of them, and one server at a time finds out whether it is over. If this
 * server has another connection selected, or none, it only leaves the jobs to the others.
 */
export async function connect<S>(pool: Pool, versions: Versions, scope: string, resolve: () => Promise<S>, scopeOf: (session: S) => string, firstMs: number): Promise<S> {
  const pass = randomUUID();
  const { rows: [known] } = await pool.query<{ reason: string; mine: boolean }>(`WITH at AS MATERIALIZED (SELECT ${clock} AS now), probe AS (
      UPDATE public.report_outages o SET worker=$2,worker_until=at.now+${serverLease} FROM at
      WHERE o.scope=$1 AND o.next_attempt_at <= at.now AND (o.worker IS NULL OR o.worker_until <= at.now) RETURNING o.scope)
    SELECT reason,EXISTS (SELECT 1 FROM probe) AS mine FROM public.report_outages WHERE scope=$1`, [scope, pass]).catch(error => {
    void giveBack(() => pool.query("UPDATE public.report_outages SET worker=NULL,worker_until=NULL WHERE worker=$1", [pass])).catch(() => {});
    throw error;
  });
  if (known && !known.mine) throw new Away(known.reason);
  let session: S;
  try {
    session = await resolve();
    if (scopeOf(session) !== scope) throw new Later("connectionChanged");
  } catch (error) {
    if (error instanceof Later || error instanceof HTTPException) {
      const here = elsewhereOf(versions), attempts = here.get(scope)?.attempts ?? 0;
      here.set(scope, { attempts: attempts + 1, until: performance.now() + Math.min(300_000, firstMs * 2 ** attempts) });
      if (known) await giveBack(() => pool.query("UPDATE public.report_outages SET worker=NULL,worker_until=NULL WHERE worker=$1", [pass]));
      throw new Away("connectionChanged");
    }
    const reason = "sourceUnavailable";
    if (known) await giveBack(() => pool.query(`UPDATE public.report_outages SET reason=$3,worker=NULL,worker_until=NULL,attempts=attempts+1,
      next_attempt_at=${clock}+least(interval '1 hour',$4*power(2,least(attempts,16))*interval '1 millisecond') WHERE scope=$1 AND worker=$2`, [scope, pass, reason, Math.round(firstMs)]));
    else await pool.query(`INSERT INTO public.report_outages (scope,reason,attempts,next_attempt_at) VALUES ($1,$2,1,${clock}+$3*interval '1 millisecond')
      ON CONFLICT DO NOTHING`, [scope, reason, Math.round(firstMs)]);
    throw new Away(reason);
  }
  if (known) await giveBack(() => pool.query("DELETE FROM public.report_outages WHERE scope=$1 AND worker=$2", [scope, pass]));
  elsewhereOf(versions).delete(scope);
  return session;
}

/** The owner has just used the connection here. */
export function connected(pool: Pool, versions: Versions, scope: string) {
  elsewhereOf(versions).delete(scope);
  return pool.query("DELETE FROM public.report_outages WHERE scope=$1", [scope]);
}
