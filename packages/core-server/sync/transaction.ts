import type { Pool, PoolClient } from "pg";
import { transaction as run } from "../database/index.ts";

/** Commits what `work` wrote, unless it returns undefined or throws. */
export function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T | undefined>): Promise<T | undefined> {
  return run(pool, work, { keep: result => result !== undefined });
}
