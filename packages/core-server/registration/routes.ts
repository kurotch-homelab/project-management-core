import { createHash, createHmac, randomBytes } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { TimeContext, TimeEntry } from "@project-management/domain/time";
import type { ProjectDirectory, ProjectScope } from "../projects/index.ts";
import { candidateReport } from "../sync/candidates.ts";
import type { ScopedActivity } from "../sync/activity.ts";
import type { Interval, registrationStore } from "./store.ts";

type Period = "today" | "week" | "month";
interface Target extends Interval { period: Period }
interface Session {
  context: TimeContext;
  directory: ProjectDirectory;
  entries: readonly TimeEntry[];
  activity: ScopedActivity;
  issuer: string;
  subject: string;
  stamp: string;
  check(): void;
}

/** Injected by the synthetic server only. Its read-back is the ordinary owner record source. */
export interface MockRegistration {
  register(input: ProjectScope & Interval & { projectId: string; clientId: string }): Promise<{ entryId: string }>;
}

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
  const { connectionId, organizationId, memberId, userId } = s.directory.scope;
  return createHash("sha256").update(JSON.stringify([s.issuer, s.subject, connectionId, organizationId, memberId, userId])).digest("hex");
}

export function registrationRoutes(store: ReturnType<typeof registrationStore> | null, mock: MockRegistration | undefined,
  session: (c: Context) => Promise<Session>) {
  const app = new Hono();
  const secret = randomBytes(32);
  app.onError((error, c) => error instanceof HTTPException ? error.getResponse() : c.body(null, 503));

  function choices(s: Session, selected: Target) {
    const { clients, projects, timeZone } = s.directory;
    const period = candidateReport(s.context, s.activity, s.entries).periods[selected.period];
    if (!period.intervals.some(row => row.start === selected.start && row.end === selected.end)) throw new HTTPException(409);
    const localDay = (instant: Temporal.Instant) => instant.toZonedDateTimeISO(timeZone).toPlainDate().toString();
    const first = localDay(Temporal.Instant.from(selected.start));
    const last = localDay(Temporal.Instant.from(selected.end).subtract({ seconds: 1 }));
    return projects.flatMap(project => {
      const membership = project.periods.find(p => p.from <= first && (p.untilExclusive === null || p.untilExclusive > last));
      const client = clients.find(c => c.id === membership?.clientId);
      if (project.archived || !client || client.archived) return [];
      const proof = [s.stamp, scopeKey(s), selected.period, period.startDate, period.endDateExclusive, selected.start,
        selected.end, client.id, client.name, project.id, project.name, project.version];
      const confirmation = createHmac("sha256", secret).update(JSON.stringify(proof)).digest("hex");
      return [{ id: project.id, name: project.name, version: project.version, clientId: client.id, clientName: client.name, confirmation }];
    });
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
    const options = previous ? [] : choices(s, selected);
    s.check();
    return c.json({ scope: s.directory.scope, state: previous ?? "available", options });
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
    const option = choices(s, selected).find(o => o.confirmation === body.confirmation);
    if (!option) return c.body(null, 409);
    s.check();
    if (!await store.reserve(key, s.directory.scope, selected, option, s.check)) return c.body(null, 409);
    // The reservation is committed before crossing the mock boundary. Every ambiguous exit stays pending.
    try {
      s.check();
      const { start, end } = selected;
      const { entryId } = await mock.register({ ...s.directory.scope, start, end, projectId: option.id, clientId: option.clientId });
      const after = await session(c);
      s.check();
      after.check();
      if (scopeKey(after) === key && after.entries.some(row => row.id === entryId && row.memberId === after.context.memberId &&
          row.projectId === option.id && row.start === start && row.end === end && row.kind === "work" && row.billable === true)) {
        await store.confirm(key, selected);
        s.check();
        return c.json({ state: "confirmed" });
      }
    } catch (error) {
      if (error instanceof HTTPException) throw error;
    }
    s.check();
    return c.json({ state: "pending" }, 202);
  });
  return app;
}
