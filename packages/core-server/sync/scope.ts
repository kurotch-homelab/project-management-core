import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { ProjectScope } from "../projects/history.ts";

/** The signed-in owner together with the verified identity of the selected connection. */
export interface OwnerScope extends ProjectScope {
  issuer: string;
  subject: string;
}

/** Compare these columns with `scopeValues` as `$1` to `$6`. */
export const scopeColumns = "owner_issuer, owner_subject, connection_id, organization_id, user_id, member_id";

export function scopeValues({ issuer, subject, connectionId, organizationId, userId, memberId }: OwnerScope) {
  return [issuer, subject, connectionId, organizationId, userId, memberId];
}

export interface ScopeRow {
  owner_issuer: string; owner_subject: string; connection_id: string; organization_id: string; user_id: string; member_id: string;
}

export function scopeOf(row: ScopeRow): OwnerScope {
  return { issuer: row.owner_issuer, subject: row.owner_subject, connectionId: row.connection_id,
    organizationId: row.organization_id, userId: row.user_id, memberId: row.member_id };
}

/** Names the scope in the saved registrations. Its form must not change. */
export function scopeKey({ issuer, subject, connectionId, organizationId, memberId, userId }: OwnerScope) {
  return createHash("sha256").update(JSON.stringify([issuer, subject, connectionId, organizationId, memberId, userId])).digest("hex");
}

/**
 * Held by a registration while it checks and reserves a candidate, and by every change of what candidates are made of.
 * Take it before the row of a device or a workspace, never while holding one. Only the row of a pairing code comes
 * before it, because that row names the scope. Nobody who holds this lock waits for a code.
 */
export async function lockCandidates(db: PoolClient, key: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}

/**
 * Lets the batches and status reports of one device pass one at a time. Take it before every other lock. A batch
 * waiting for the candidates does not hold its device row yet, and a status must not answer before that batch.
 */
export async function lockDeviceTurn(db: PoolClient, deviceId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 2))", [deviceId]);
}

/** For a batch of events. Batches of several devices do not wait for each other. Devices without an owner have no candidates. */
export async function shareCandidates(db: PoolClient, deviceId: string) {
  // The scope of a device never changes, so it can be read before the lock.
  const { rows: [row] } = await db.query<ScopeRow>(`SELECT ${scopeColumns} FROM public.sync_devices WHERE device_id = $1`, [deviceId]);
  if (row?.owner_issuer) await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [scopeKey(scopeOf(row))]);
}
