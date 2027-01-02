import { createHmac, randomBytes } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { TimeContext, TimeEntry } from "@project-management/domain/time";
import type { ProjectDirectory, ProjectScope } from "../projects/index.ts";
import { candidateReport } from "../sync/candidates.ts";
import type { PoolClient } from "pg";
import type { ScopedActivity } from "../sync/activity.ts";
import { scopeKey as ownerScopeKey } from "../sync/scope.ts";
import type { Interval, registrationStore } from "./store.ts";

type Period = "today" | "week" | "month";
interface Target extends Interval { period: Period }
interface Session {
  context: TimeContext;
  directory: ProjectDirectory;
  entries: readonly (TimeEntry & { otherMember?: true })[];
  activity: ScopedActivity;
  /** The same read at the same snapshot, inside a transaction. */
  readActivity(db: PoolClient): Promise<ScopedActivity>;
  issuer: string;
  subject: string;
  stamp: string;
  check(): void;
}

/**
 * Where a confirmed candidate is registered. Its read-back is the ordinary owner record source.
 * Throw `RegistrationRefused` only when the destination certainly created nothing.
 */
export interface TimeRegistration {
  register(input: ProjectScope & Interval & { projectId: string; clientId: string }): Promise<{ entryId: string }>;
}
/** @deprecated Use TimeRegistration. */
export type MockRegistration = TimeRegistration;
export class RegistrationRefused extends Error {}

function target(value: Record<string, unknown>): Target | null {
  const { period, start, end } = value;
  const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  if ((period !== "today" && period !== "week" && period !== "month") ||
      typeof start !== "string" || typeof end !== "string" || !utc.test(start) || !utc.test(end) ||
      !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)) || start >= end ||
      new Date(start).toISOString() !== start.replace("Z", ".000Z") || new Date(end).toISOString() !== end.replace("Z", ".000Z")) return null;
  return { period, start, end };
}

function scopeKey(s: Session) {
  return ownerScopeKey({ ...s.directory.scope, issuer: s.issuer, subject: s.subject });
}

export function registrationRoutes(store: ReturnType<typeof registrationStore> | null, mock: TimeRegistration | undefined,
  session: (c: Context) => Promise<Session>) {
  const app = new Hono();
  const secret = randomBytes(32);
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.body(null, 503));

  function assignments(s: Session, selected: Interval) {
    const { clients, projects, timeZone } = s.directory;
    const localDay = (instant: Temporal.Instant) => instant.toZonedDateTimeISO(timeZone).toPlainDate().toString();
    const first = localDay(Temporal.Instant.from(selected.start));
    const last = localDay(Temporal.Instant.from(selected.end).subtract({ seconds: 1 }));
    return projects.flatMap(project => {
      const membership = project.periods.find(p => p.from <= first && (p.untilExclusive === null || p.untilExclusive > last));
      const client = clients.find(c => c.id === membership?.clientId);
      if (project.archived || !client || client.archived) return [];
      return [{ id: project.id, name: project.name, version: project.version, clientId: client.id, clientName: client.name }];
    });
  }

  function matchesReceipt(s: Session, selected: Interval, entryId: string, projectId: string, clientId: string, version: number) {
    return assignments(s, selected).some(p => p.id === projectId && p.clientId === clientId && p.version === version) &&
      s.entries.some(row => row.id === entryId && !row.otherMember && row.memberId === s.context.memberId && row.projectId === projectId &&
        row.start === selected.start && row.end === selected.end && row.kind === "work" && row.billable === true);
  }

  function choices(s: Session, selected: Target, activity = s.activity) {
    const period = candidateReport(s.context, activity, s.entries).periods[selected.period];
    const candidate = period.intervals.find(row => row.start === selected.start && row.end === selected.end);
    // Work going on in an open candidate would change it after it was registered.
    if (!candidate || candidate.open) throw new HTTPException(409);
    const { workspaces, projectId, allocated, open } = candidate;
    const options = assignments(s, selected).map(project => {
      const proof = [s.stamp, scopeKey(s), selected.period, period.startDate, period.endDateExclusive, selected.start,
        selected.end, project.clientId, project.clientName, project.id, project.name, project.version,
        workspaces, projectId, allocated, open];
      const confirmation = createHmac("sha256", secret).update(JSON.stringify(proof)).digest("hex");
      return { ...project, confirmation };
    });
    return { candidate: { workspaces, projectId, allocated }, options };
  }

  app.get("/", async c => {
    if (!mock || !store) return c.json({ enabled: false, pending: [] });
    const s = await session(c);
    const pending = await store.pending(scopeKey(s));
    s.check();
    return c.json({ enabled: true, scope: s.directory.scope, pending });
  });
  app.get("/review", async c => {
    if (!mock || !store) return c.body(null, 403);
    const selected = target(c.req.query());
    if (!selected) return c.body(null, 400);
    const s = await session(c);
    const previous = await store.previous(scopeKey(s), selected);
    const { candidate, options } = previous ? { options: [] } : choices(s, selected);
    s.check();
    let state: "available" | "pending" | "confirmed" | "needsReview" = previous?.state ?? "available";
    if (previous?.state === "confirmed" && !(previous.exact && previous.entryId && previous.version !== null &&
        matchesReceipt(s, selected, previous.entryId, previous.projectId, previous.clientId, Number(previous.version)))) {
      state = "needsReview";
    }
    return c.json({ scope: s.directory.scope, state, options, ...(candidate && { candidate }) });
  });
  app.post("/confirm", bodyLimit({ maxSize: 2048 }), async c => {
    if (!mock || !store) return c.body(null, 403);
    if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") return c.body(null, 415);
    const body: unknown = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Object.keys(body).length !== 4 ||
        !("confirmation" in body) || typeof body.confirmation !== "string") return c.body(null, 400);
    const selected = target(body);
    if (!selected) return c.body(null, 400);
    const s = await session(c);
    const key = scopeKey(s);
    const option = choices(s, selected).options.find(o => o.confirmation === body.confirmation);
    if (!option) return c.body(null, 409);
    s.check();
    const reserved = await store.reserve(key, s.directory.scope, selected, option, s.check, async db =>
      choices(s, selected, await s.readActivity(db)).options.some(o => o.confirmation === body.confirmation));
    if (!reserved) return c.body(null, 409);
    // The reservation is committed before crossing the registration boundary. Every ambiguous exit stays pending.
    try {
      s.check();
      const { start, end } = selected;
      const { entryId } = await mock.register({ ...s.directory.scope, start, end, projectId: option.id, clientId: option.clientId });
      const after = await session(c);
      s.check();
      after.check();
      if (scopeKey(after) === key && after.stamp === s.stamp &&
          matchesReceipt(after, selected, entryId, option.id, option.clientId, option.version) &&
          await store.confirm(key, after.directory.scope, selected, option, entryId, after.check)) {
        after.check();
        return c.json({ state: "confirmed" });
      }
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      // A definite refusal created nothing: release the reservation so the owner can choose again.
      if (error instanceof RegistrationRefused && await store.release(key, selected)) {
        return c.json({ state: "refused" }, 409);
      }
    }
    s.check();
    return c.json({ state: "pending" }, 202);
  });
  return app;
}
