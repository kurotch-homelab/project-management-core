import { HTTPException } from "hono/http-exception";
import type { PoolClient } from "pg";
import { validDate } from "../projects/history.ts";
import { record } from "../sync/batch.ts";
import type { CheckedTime, RevisionTime } from "./standing.ts";
import type { ReportDivision } from "./parts.ts";

export interface ReportRevision { revision: number; body: string; approvedAt: string | null }
export interface ReportReview { originalVersion: number; current: boolean; revisions: ReportRevision[];
  /** Something behind the original belongs to another client by now. Approving it takes the owner's word. */ moved?: true }
/** For the owner's screen. */
export interface ShownReview extends Omit<ReportReview, "revisions"> { revisions: (ReportRevision & { division: ReportDivision })[] }
export type ReportChange =
  | { action: "save"; revision: number; approved: boolean; body: string;
      /** The registered time this text was brought in line with. It is refused unless it is the time of now. */ time?: CheckedTime }
  | { action: "approve"; revision: number; /** The owner was told that the sources have moved. */ moved?: true };

function validTime(value: unknown): value is CheckedTime {
  const named = (item: unknown) => typeof item === "string" && item.length > 0 && item.length <= 200;
  return record(value) && Object.keys(value).length === 2 && Array.isArray(value.hours) && value.hours.length <= 10_000 && Array.isArray(value.entries) && value.entries.length <= 10_000 &&
    value.entries.every(named) && value.hours.every(row => record(row) && Object.keys(row).length === 3 && named(row.projectId) && typeof row.date === "string" && validDate(row.date) &&
      typeof row.seconds === "number" && Number.isSafeInteger(row.seconds) && row.seconds > 0);
}

export function validChange(value: unknown): value is ReportChange {
  if (!value || typeof value !== "object" || !("revision" in value) || !("action" in value) ||
      !Number.isInteger(value.revision) || Number(value.revision) < 1 || Number(value.revision) > 2147483647) return false;
  if (value.action === "approve") return Object.keys(value).length === 2 || Object.keys(value).length === 3 && "moved" in value && value.moved === true;
  return value.action === "save" && Object.keys(value).length === ("time" in value ? 5 : 4) && (!("time" in value) || validTime(value.time)) && "approved" in value && typeof value.approved === "boolean" &&
    "body" in value && typeof value.body === "string" && !!value.body.trim() && !value.body.includes("\0") && !/[\uD800-\uDFFF]/u.test(value.body);
}

const periodKey = "scope=$1 AND client_id=$2 AND extension_id=$3 AND period=$4";
const revisionKey = periodKey + " AND original_version=$5";

// Revision 1 always reads its body from the immutable original, including originals created before migration.
export async function readReview(db: PoolClient, period: string[], id: string, history: boolean): Promise<ReportReview> {
  const { rows: [original] } = await db.query<{ version: number; body: string; current: boolean }>(
    `SELECT version,body,version=(SELECT max(version) FROM public.report_originals WHERE ${periodKey}) AS current
     FROM public.report_originals WHERE ${periodKey} AND job_id=$5`, [...period, id]);
  if (!original) throw new HTTPException(404);
  const { rows } = await db.query<{ revision: number; body: string | null; approved_at: Date | null }>(
    `SELECT revision,body,approved_at FROM public.report_revisions WHERE ${revisionKey}
     ORDER BY revision ${history ? "ASC" : "DESC LIMIT 1"}`, [...period, original.version]);
  const revisions = rows.map(row => ({ revision: row.revision, body: row.body ?? original.body, approvedAt: row.approved_at?.toISOString() ?? null }));
  if (!rows.length || (history && rows[0].revision !== 1)) revisions.unshift({ revision: 1, body: original.body, approvedAt: null });
  return { originalVersion: original.version, current: original.current, revisions };
}

export async function updateReview(db: PoolClient, period: string[], review: ReportReview, change: ReportChange, time: RevisionTime | null = null) {
  const latest = review.revisions.at(-1)!;
  if (!review.current || latest.revision !== change.revision) throw new HTTPException(409);
  const key = [...period, review.originalVersion, change.revision];
  const columns = "scope,client_id,extension_id,period,original_version,revision";
  if (change.action === "approve") {
    if (!latest.approvedAt) {
      if (latest.revision === 1) {
        await db.query(`INSERT INTO public.report_revisions (${columns},approved_at) VALUES ($1,$2,$3,$4,$5,$6,public.report_clock())`, key);
      } else {
        await db.query(`UPDATE public.report_revisions SET approved_at=public.report_clock() WHERE ${revisionKey} AND revision=$6`, key);
      }
    }
    return;
  }
  if (change.approved !== (latest.approvedAt !== null)) throw new HTTPException(409);
  if (change.body !== latest.body || time) {
    // A change of the words alone leaves the time as it was checked before.
    await db.query(`INSERT INTO public.report_revisions (${columns},body,time) VALUES ($1,$2,$3,$4,$5,$6::integer+1,$7,
      coalesce($8::jsonb,(SELECT time FROM public.report_revisions WHERE ${revisionKey} AND revision=$6)))`, [...key, change.body, time && JSON.stringify(time)]);
  }
}
