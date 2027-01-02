import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { HTTPException } from "hono/http-exception";
import type { Pool } from "pg";

/*
 * Every kind of waiting work follows the rules in this file: bullets, texts for devices, texts that came back and
 * automatic drafts. A row says when its turn is. The one that has been due longest goes first. What could not be done
 * gets a later turn, so it is behind everything that is due by then and nothing can wait forever.
 */

/** How long a server may be silent before another one takes over its job. */
export const workerLease = "interval '2 minutes'";
export const workerFree = "(worker IS NULL OR worker_until <= clock_timestamp())";

export const isDue = "next_attempt_at <= clock_timestamp()";
export const inTurn = "next_attempt_at, created_at, id";
export const retryMs = 30_000;

/** SET clause for something that failed: twice as long each time, up to an hour. */
export const later = (firstMs: number) =>
  `attempts=attempts+1,next_attempt_at=clock_timestamp()+least(interval '1 hour',${Math.round(firstMs)}*power(2,least(attempts,16))*interval '1 millisecond')`;
/** SET clause for something that may go on at once, behind what is already due. */
export const again = "next_attempt_at=clock_timestamp()";

export interface JobRow { scope: string; client_id: string; extension_id: string; period: string; id: string; setting_version: number; worker: string }
export const jobColumns = "scope,client_id,extension_id,period,id,setting_version";

/** Takes the pending job whose turn it is among those that meet the condition. Its parameters start at $2. */
export async function takeNext(pool: Pool, condition: string, values: readonly unknown[]): Promise<JobRow | undefined> {
  const { rows } = await pool.query<JobRow>(`UPDATE public.report_jobs SET worker=$1,worker_until=clock_timestamp()+${workerLease}
    WHERE ctid=(SELECT j.ctid FROM public.report_jobs j WHERE j.state='pending' AND ${workerFree} AND ${isDue} AND ${condition}
      ORDER BY ${inTurn} LIMIT 1 FOR UPDATE OF j SKIP LOCKED) RETURNING ${jobColumns},worker`, [randomUUID(), ...values]);
  return rows[0];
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
 * this server after the database has come back. After two minutes the lease has ended by itself.
 */
export async function giveBack(write: () => Promise<unknown>, firstMs: number) {
  try { await write(); } catch (error) {
    void (async () => {
      const until = performance.now() + 120_000;
      for (let wait = Math.min(firstMs, 1000); performance.now() < until; wait = Math.min(2 * wait, 10_000)) {
        await delay(wait, undefined, { ref: false });
        try { await write(); return; } catch { /* Still away. */ }
      }
    })();
    throw error;
  }
}

/** Not possible at the moment. That is no failure of the job: it waits for its next turn. */
export class Later extends Error {
  readonly reason: string | null;
  /** Nothing has to recover first. */
  readonly atOnce: boolean;
  constructor(reason: string | null, atOnce = reason === "changed") { super(reason ?? undefined); this.reason = reason; this.atOnce = atOnce; }
}

/** Code of an extension failed. Waiting only helps if it was reading something that can recover. */
export class ExtensionFailure extends Error {
  readonly reason: "extensionFailed" | "extensionReadFailed";
  readonly hopeless: boolean;
  constructor(reason: "extensionFailed" | "extensionReadFailed", hopeless: boolean) { super(reason); this.reason = reason; this.hopeless = hopeless; }
}
/** After this many reads in a row, over about half an hour, an extension is taken to be broken. */
export const mostExtensionReads = 6;

/** Runs code of an extension that depends on nothing outside. An error there comes back every time. */
export function extensionCode<T>(run: () => T): T {
  const failed = (error: unknown): never => { throw error instanceof HTTPException || error instanceof Later ? error : new ExtensionFailure("extensionFailed", true); };
  try {
    const value = run();
    return value instanceof Promise ? value.catch(failed) as T : value;
  } catch (error) { return failed(error); }
}

export const refused = (error: unknown) => error instanceof HTTPException && [401, 403, 404, 409].includes(error.status);

export type Outcome = { state: "denied" | "failed"; reason: string | null } | { later: true; reason: string | null; atOnce: boolean };

/** What becomes of a job after an error, the same for every kind. `attempts` counts the earlier turns without success. */
export function outcome(error: unknown, attempts: number): Outcome {
  if (refused(error)) return { state: "denied", reason: null };
  if (error instanceof Later) return { later: true, reason: error.reason, atOnce: error.atOnce };
  if (error instanceof ExtensionFailure) {
    return error.hopeless || attempts + 1 >= mostExtensionReads ? { state: "failed", reason: error.reason } : { later: true, reason: error.reason, atOnce: false };
  }
  // The rest is the database, a connection or this server. It says nothing about the job.
  return { later: true, reason: "serverUnavailable", atOnce: false };
}
