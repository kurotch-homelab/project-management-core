import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createPool } from "../database/index.ts";

/**
 * Ends a run that hangs, for whole tests and for single waits. It is far beyond anything that happens, also on a slow or
 * busy machine, so no result depends on it. What a test expects to happen in time is waited for with `reached`.
 */
export const hang = Number(process.env.TEST_HANG_MS ?? 15 * 60_000);

/** Asks until the answer is accepted. */
export async function reached(read, accept = Boolean, explain = async () => "") {
  const started = performance.now();
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    // A little before the test itself is ended, so that it can still say what it was waiting for.
    if (performance.now() - started > hang * 0.9) assert.fail(`The expected state was not reached: ${JSON.stringify(value)} ${await explain()}`);
    await delay(10);
  }
}

export async function disposableDatabase(t, migrations) {
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const url = new URL("postgresql://summary_demo@localhost/summary_demo");
  url.searchParams.set("host", process.env.PGHOST);
  const admin = createPool({ connectionString: url.href });
  const name = "fixture_" + crypto.randomUUID().replaceAll("-", "");
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } finally {
    await admin.end();
  }
  url.pathname = "/" + name;
  const pool = createPool({ connectionString: url.href });
  t.after(() => pool.end());
  for (const migration of migrations) {
    await pool.query(await readFile(new URL("../" + migration, import.meta.url), "utf8"));
  }
  return { pool, url };
}

/** How many connections wait for a lock right now. Something that has to wait shows up here, however slow the machine is. */
export const blocked = async pool => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rowCount;

/**
 * Waits until every transaction that is open now has ended, and with them their locks. Later ones are of no interest, so
 * work that goes on in the background neither disturbs this nor hides one that was left behind.
 */
export async function earlierEnded(pool) {
  const { rows: [{ now }] } = await pool.query("SELECT clock_timestamp()::text AS now");
  await reached(async () => (await pool.query(`SELECT pid,query FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend'
    AND pid<>pg_backend_pid() AND xact_start < $1`, [now])).rows, rows => !rows.length);
}

export function mailDatabase(t) {
  return disposableDatabase(t, ["mail/001_owner_mail.sql", "projects/001_project_history.sql", "contracts/001_monthly_contracts.sql",
    "sync/001_device_events.sql", "sync/002_candidate_scope.sql", "sync/003_device_pairing.sql"]);
}
