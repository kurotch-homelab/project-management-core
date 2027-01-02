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

/** Names the scope in the saved registrations. Its form must not change. */
export function scopeKey({ issuer, subject, connectionId, organizationId, memberId, userId }: OwnerScope) {
  return createHash("sha256").update(JSON.stringify([issuer, subject, connectionId, organizationId, memberId, userId])).digest("hex");
}

/** Held by a registration while it checks and reserves a candidate, and by every change of what candidates are made of. */
export async function lockCandidates(db: PoolClient, key: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
}
