import type { Pool, PoolClient } from "pg";
import { lockAuthorizedDevice, type AuthorizedDevice } from "../sync/auth.ts";
import { identifier, record, workspaceName } from "../sync/batch.ts";
import { scopeColumns } from "../sync/scope.ts";
import { transaction } from "../sync/transaction.ts";
import { extensionScopeKey, type ExtensionScope } from "../extensions/registry.ts";
import { clip, reportMaterial } from "./redact.ts";
import { lockOwner } from "./standing.ts";

export interface DeviceMaterial {
  materialId: string;
  workspace: string;
  at: string;
  kind: "request" | "reply" | "commit";
  session: string;
  text: string;
}

const hex = /^[0-9a-f]{64}$/;
const kinds = ["request", "reply", "commit"];
const retention = "interval '120 days'";

function instant(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) &&
    !value.startsWith("0000") && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value.replace("Z", ".000Z");
}

function material(value: unknown): value is DeviceMaterial {
  return record(value) && Object.keys(value).length === 6 &&
    typeof value.materialId === "string" && hex.test(value.materialId) && workspaceName(value.workspace) && instant(value.at) &&
    typeof value.kind === "string" && kinds.includes(value.kind) && typeof value.session === "string" && hex.test(value.session) &&
    typeof value.text === "string" && value.text.length <= 8000 && /\S/.test(value.text) && [...value.text].length <= 4000;
}

export function parseMaterials(value: Record<string, unknown>) {
  const { deviceId, items } = value;
  return Object.keys(value).length === 2 && identifier(deviceId) && Array.isArray(items) && items.length >= 1 && items.length <= 100 &&
    items.every(material) ? { deviceId, items } : null;
}

/** The owner the device was registered for. Devices registered before owners were recorded have none. */
export async function deviceOwner(db: Pool | PoolClient, deviceId: string): Promise<ExtensionScope | null> {
  const { rows: [row] } = await db.query<Record<string, string | null>>(
    `SELECT ${scopeColumns} FROM public.sync_devices WHERE device_id = $1`, [deviceId]);
  if (!row?.owner_issuer) return null;
  return { issuer: row.owner_issuer, subject: row.owner_subject!, connectionId: row.connection_id!,
    organizationId: row.organization_id!, userId: row.user_id!, memberId: row.member_id! };
}

/**
 * Saves each record once for the owner, whichever device sends it first. Returns the received IDs,
 * or undefined when the credential is no longer valid.
 */
export function saveMaterials(pool: Pool, device: AuthorizedDevice, items: readonly DeviceMaterial[]) {
  return transaction(pool, async db => {
    if (await lockAuthorizedDevice(db, device) === undefined) return undefined;
    const owner = await deviceOwner(db, device.deviceId);
    if (!owner) return undefined;
    const first = new Map<string, DeviceMaterial>();
    for (const item of items) if (!first.has(item.materialId)) first.set(item.materialId, item);
    const rows = [...first.values()].map(item => ({ ...item, text: clip(reportMaterial(item.text, item.workspace), 4000) }))
      .filter(item => item.text.trim())
      // Two devices sending the same records insert them in the same order and cannot block each other.
      .sort((a, b) => a.materialId < b.materialId ? -1 : 1);
    await db.query(`
      INSERT INTO public.report_materials (scope, id, device_id, workspace, at, kind, session, text)
      SELECT $1, id, $2, workspace, at, kind, session, text
      FROM unnest($3::text[], $4::text[], $5::timestamptz[], $6::text[], $7::text[], $8::text[]) AS item(id, workspace, at, kind, session, text)
      WHERE at > clock_timestamp() - ${retention}
      ON CONFLICT DO NOTHING`, [extensionScopeKey(owner), device.deviceId, rows.map(r => r.materialId), rows.map(r => r.workspace),
      rows.map(r => r.at), rows.map(r => r.kind), rows.map(r => r.session), rows.map(r => r.text)]);
    return [...first.keys()];
  });
}

export interface MaterialWorkspace { workspace: string; count: number; firstAt: string; latestAt: string }

export async function listMaterialWorkspaces(pool: Pool, scope: string): Promise<MaterialWorkspace[]> {
  const { rows } = await pool.query<{ workspace: string; count: number; first: Date; latest: Date }>(`
    SELECT workspace, count(*)::int AS count, min(at) AS first, max(at) AS latest FROM public.report_materials
    WHERE scope = $1 AND text IS NOT NULL GROUP BY workspace ORDER BY workspace`, [scope]);
  return rows.map(row => ({ workspace: row.workspace, count: row.count, firstAt: row.first.toISOString(), latestAt: row.latest.toISOString() }));
}

/** Removes the texts with everything in progress that may contain them. Saved drafts belong to the owner and stay. */
export async function deleteMaterials(pool: Pool, owner: ExtensionScope, workspace: string) {
  const scope = extensionScopeKey(owner);
  return await transaction(pool, async db => {
    await lockOwner(db, owner);
    const { rowCount } = await db.query(
      "UPDATE public.report_materials SET text = NULL WHERE scope = $1 AND workspace = $2 AND text IS NOT NULL", [scope, workspace]);
    if (rowCount) {
      await db.query("DELETE FROM public.report_summaries WHERE scope = $1", [scope]);
      await db.query("UPDATE public.report_runs SET state = 'discarded', output = NULL, context = NULL WHERE scope = $1 AND state IN ('running','received')", [scope]);
    }
    return rowCount ?? 0;
  }) ?? 0;
}

/** A record expires 120 days after it was made, or after it arrived if its clock was ahead. */
export async function purgeMaterials(pool: Pool) {
  await pool.query(`DELETE FROM public.report_materials WHERE at <= clock_timestamp() - ${retention} OR received_at <= clock_timestamp() - ${retention}`);
  await pool.query(`DELETE FROM public.report_summaries WHERE created_at <= clock_timestamp() - ${retention}`);
}
