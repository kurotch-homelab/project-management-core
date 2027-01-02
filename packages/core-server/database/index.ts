import { Pool, type PoolClient, type PoolConfig } from "pg";

/*
 * The one place where connections to the database are made and transactions are run. A connection can break at any
 * moment. Then its work fails, the connection is thrown away, PostgreSQL gives up its locks, and the next use opens a
 * new one. The process goes on.
 */

/** The kind of the failure and its code. A message can carry values or SQL, so it is left out. */
function lostLine(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return `database connection lost (${typeof code === "string" && /^[A-Z0-9_]{2,20}$/.test(code) ? code : "closed"})`;
}

/**
 * Every pool of the server and of the extensions beside it comes from here. Without a listener on each connection, in use
 * or not, Node would end the whole process when one of them breaks.
 */
export function createPool(config: PoolConfig = {}, log: (line: string) => void = line => console.error(line)): Pool {
  const pool = new Pool({
    // While the database is away or all connections are in use, a request fails in the end instead of waiting for ever.
    connectionTimeoutMillis: 30_000, keepAlive: true, keepAliveInitialDelayMillis: 10_000, ...config });
  // The pool passes on what the connection below has already reported.
  pool.on("error", () => {});
  pool.on("connect", client => {
    let lost = false;
    client.on("error", error => {
      // One break can be told in several ways.
      if (!lost) log(lostLine(error));
      lost = true;
    });
  });
  return pool;
}

export interface TransactionOptions<T> {
  begin?: string;
  /** False rolls back although nothing went wrong. */
  keep?(result: T): boolean;
}

/**
 * Commits what `work` wrote unless it throws. If the connection breaks while the commit is answered, it may have been
 * saved all the same. The error says so to nobody, so repeat the work only if doing it twice has the effect of once.
 */
export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>, { begin = "BEGIN", keep = () => true }: TransactionOptions<T> = {}): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query(begin);
    const result = await work(client);
    const end = keep(result) ? "COMMIT" : "ROLLBACK";
    // PostgreSQL answers the commit of a failed transaction with a rollback, not with an error.
    if ((await client.query(end)).command !== end) throw new Error("Transaction was rolled back");
    return result;
  } catch (error) {
    // The first error is the one that tells what happened.
    await client.query("ROLLBACK").catch(() => { broken = true; });
    throw error;
  } finally {
    client.release(broken);
  }
}
