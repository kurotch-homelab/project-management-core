import type { Pool } from "pg";
import { ownerPolicy } from "../auth/owner.ts";
import { connectionSettings } from "../auth/connection.ts";
import { createMonthlyContractStore } from "../contracts/index.ts";
import { createProjectHistoryStore } from "../projects/index.ts";
import { ownerSummarySource } from "../summary/owner-source.ts";
import { composeSummary } from "./summary.ts";
import { mailStore, type MailKind, type MailOwner } from "./store.ts";

export type { MailKind, MailOwner, MailPreferences } from "./store.ts";
export type OwnerSummaryMessage = Awaited<ReturnType<typeof composeSummary>> & { recipient: MailOwner };

/** Explicit host operation. The caller's test mailbox acknowledges acceptance or a definite rejection. */
export async function deliverOwnerSummary(env: NodeJS.ProcessEnv, pool: Pool, kind: MailKind, asOf: string,
  accept: (message: OwnerSummaryMessage) => Promise<"accepted" | "rejected">) {
  const policy = ownerPolicy(env);
  const issuer = env.OIDC_ISSUER;
  if (policy?.mode !== "fixed-subject" || !issuer || (kind !== "weekly" && kind !== "monthly")) {
    throw new Error("Invalid summary configuration");
  }
  const recipient = { issuer, subject: policy.subject };
  const store = mailStore(pool, recipient);
  if (!(await store.read())[kind]) return "disabled";
  const settings = connectionSettings(env);
  const connection = await settings.selectedConnection();
  if (!connection) return "unconnected";
  const sources = await ownerSummarySource(connection, createProjectHistoryStore(pool), { pool, owner: recipient, asOf });
  const summary = await composeSummary(kind, sources, createMonthlyContractStore(pool));
  const claim = await store.reserve(kind, summary.startDate);
  if (claim !== "reserved") return claim;
  // The selection may change while building the message or waiting for the database lock.
  let current;
  try {
    current = await settings.selectedConnection();
  } catch (error) {
    await store.finish(kind, summary.startDate, false);
    throw error;
  }
  if (current?.organizationId !== connection.organizationId) {
    await store.finish(kind, summary.startDate, false);
    return "connectionChanged";
  }

  // The committed reservation survives a crash or a lost acknowledgement. Only an explicit
  // rejection proves that the recipient did not accept the message and makes a retry safe.
  const answer = await accept({ recipient, ...summary });
  if (answer !== "accepted" && answer !== "rejected") throw new Error("Unknown delivery outcome");
  await store.finish(kind, summary.startDate, answer === "accepted");
  return answer;
}
