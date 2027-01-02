import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPool } from "../database/index.ts";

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

export function mailDatabase(t) {
  return disposableDatabase(t, ["mail/001_owner_mail.sql", "projects/001_project_history.sql", "contracts/001_monthly_contracts.sql",
    "sync/001_device_events.sql", "sync/002_candidate_scope.sql", "sync/003_device_pairing.sql"]);
}
