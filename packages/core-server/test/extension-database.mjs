import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";

export async function extensionDatabase(t) {
  assert.ok(process.env.PGHOST?.startsWith("/"));
  const url = new URL("postgresql://summary_demo@localhost/summary_demo");
  url.searchParams.set("host", process.env.PGHOST);
  const admin = new Pool({ connectionString: url.href });
  const name = "extension_" + crypto.randomUUID().replaceAll("-", "");
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } finally {
    await admin.end();
  }
  url.pathname = "/" + name;
  const pool = new Pool({ connectionString: url.href });
  t.after(() => pool.end());
  for (const migration of ["001_client_extensions.sql", "002_running_jobs.sql"]) {
    await pool.query(await readFile(new URL("../extensions/" + migration, import.meta.url), "utf8"));
  }
  return { pool, url };
}
