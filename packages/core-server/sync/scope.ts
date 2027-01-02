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
