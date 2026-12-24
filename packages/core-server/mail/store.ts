import type { Pool, PoolClient } from "pg";

export type MailKind = "weekly" | "monthly";
export interface MailOwner { issuer: string; subject: string }
export interface MailPreferences { weekly: boolean; monthly: boolean }

interface Saved extends MailPreferences { version: string }
const defaults: Saved = { weekly: false, monthly: false, version: "0" };

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export function mailStore(pool: Pool, owner: MailOwner) {
  const identity = [owner.issuer, owner.subject];
  const select = "SELECT weekly, monthly, version::text FROM owner_mail_preferences WHERE issuer=$1 AND subject=$2";
  return {
    async read(): Promise<Saved> {
      return (await pool.query<Saved>(select, identity)).rows[0] ?? defaults;
    },
    save(kind: MailKind, enabled: boolean, version: string, checkSession: () => void) {
      return transaction(pool, async client => {
        await client.query("INSERT INTO owner_mail_preferences (issuer, subject) VALUES ($1,$2) ON CONFLICT DO NOTHING", identity);
        const column = kind === "weekly" ? "weekly" : "monthly";
        const saved = await client.query<Saved>(`UPDATE owner_mail_preferences SET ${column}=$3, version=version+1
          WHERE issuer=$1 AND subject=$2 AND version::text=$4 RETURNING weekly, monthly, version::text`,
          [...identity, enabled, version]);
        checkSession();
        return saved.rows[0];
      });
    },
    reserve(kind: MailKind, start: string) {
      return transaction(pool, async client => {
        const prefs = (await client.query<Saved>(select + " FOR UPDATE", identity)).rows[0];
        if (!prefs?.[kind]) return "disabled" as const;
        const result = await client.query(`INSERT INTO owner_mail_deliveries (issuer, subject, kind, start_date, state)
          VALUES ($1,$2,$3,$4,'pending') ON CONFLICT DO NOTHING`, [...identity, kind, start]);
        return result.rowCount ? "reserved" as const : "alreadyReserved" as const;
      });
    },
    async finish(kind: MailKind, start: string, accepted: boolean) {
      const key = " WHERE issuer=$1 AND subject=$2 AND kind=$3 AND start_date=$4 AND state='pending'";
      await pool.query((accepted ? "UPDATE owner_mail_deliveries SET state='accepted'" : "DELETE FROM owner_mail_deliveries") + key,
        [...identity, kind, start]);
    },
  };
}
