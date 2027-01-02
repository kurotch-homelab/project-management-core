import assert from "node:assert/strict";
import test from "node:test";
import { forecastMonth, type ForecastInput } from "../forecast/index.ts";

// Day 1 is January 1. Negative days belong to December.
const date = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
type Period = { project: string; client: string; first: number; last: number };
type Entry = { project: string | null; client: string | null; day: number; seconds: number };
const key = (client: string | null, project: string | null) => JSON.stringify([client, project]);

test("weekday forecasts match a daily ledger over 4000 reproducible calendars", () => {
  let state = 731;
  const draw = (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * size);
  };
  let shortHistories = 0;
  for (let trial = 0; trial < 4000; trial++) {
    const today = 1 + draw(31);
    const coverage = draw(24);
    const periods: Period[] = [];
    const entries: Entry[] = [];
    const absent = new Set<number>();
    for (let d = today; d <= 31; d++) if (draw(8) === 0) absent.add(d);
    for (const project of ["p", "q", "r"]) {
      const last = today - 10 + draw(15);
      const next = last + draw(7);
      periods.push({ project, client: "a", first: -30, last });
      if (draw(4)) periods.push({ project, client: draw(2) ? "a" : "b", first: next, last: 45 });
    }
    for (let day = today - coverage; day <= today; day++) {
      const project = ["p", "q", "r", null][draw(4)];
      const client = periods.find(p => p.project === project && p.first <= day && day < p.last)?.client ?? null;
      // Each account can record a separate amount for the same project and day.
      for (let account = 0; account < 2; account++) {
        if (draw(3)) entries.push({ day, project, client, seconds: draw(30) });
      }
    }
    const input: ForecastInput = { month: "2026-01", today: date(today), historyFrom: date(today - coverage),
      absentDates: [...absent].map(date), projects: periods.map(p => ({
        id: p.project, clientId: p.client, from: date(p.first), untilExclusive: date(p.last),
      })), breakdown: entries.map(e => ({ projectId: e.project, clientId: e.client, date: date(e.day), seconds: e.seconds })) };
    const keys = new Set([
      ...periods.filter(p => p.last > 1 && p.first <= 31).map(p => key(p.client, p.project)),
      ...entries.filter(e => e.day >= 1).map(e => key(e.client, e.project)),
    ]);
    const first = coverage >= 14 ? today - 14 : Math.max(1, today - coverage);
    const samples = entries.filter(e => e.day >= first && e.day < today);
    const divisor = coverage >= 14 ? 2 : today - first;
    const expected = [...keys].sort().map(id => {
      const [client, project]: [string | null, string | null] = JSON.parse(id);
      const eligible = periods.filter(p => p.client === client && p.project === project);
      const actual = entries.filter(e => e.day >= 1 && e.client === client && e.project === project)
        .reduce((sum, e) => sum + e.seconds, 0);
      const ownsSample = (e: Entry) => e.project === project && (e.client === client ||
        (e.client === null && eligible.some(p => e.day < p.first && p.first <= today && p.last > today)));
      const own = samples.filter(ownsSample);
      let reason: "membershipHistory" | undefined;
      let unknown = false;
      let numerator = 0;
      for (let day = today; day <= 31; day++) {
        if (absent.has(day) || !eligible.some(p => p.first <= day && day < p.last)) continue;
        if (!own.some(e => e.seconds > 0) && samples.some(e => e.project === project && e.seconds > 0)) {
          reason = "membershipHistory";
        }
        if (reason || !divisor) { unknown = true; break; }
        // Read the ledger anew for each predicted day; no precomputed weekday buckets.
        const matching = own.filter(e => coverage < 14 || (day - e.day) % 7 === 0);
        const booked = entries.filter(e => e.day === today && day === today && e.project === project && e.client === client);
        numerator += Math.max(0, matching.reduce((sum, e) => sum + e.seconds, 0) -
          divisor * booked.reduce((sum, e) => sum + e.seconds, 0));
      }
      // Walk the window day by day: whose was the project, and had unassigned work been seen by then?
      let history = 0, seen = false;
      for (let day = first; day < today; day++) {
        const holder = periods.find(p => p.project === project && p.first <= day && day < p.last)?.client ?? null;
        seen ||= samples.some(e => e.day === day && e.project === project && e.client === null && e.seconds > 0);
        if (holder === client || (holder === null && seen && eligible.some(p => day < p.first && p.first <= today && today < p.last))) history++;
      }
      const ahead = Array.from({ length: 32 - today }, (_, i) => today + i).some(day => !absent.has(day) && eligible.some(p => p.first <= day && day < p.last));
      const short = project !== null && ahead && !unknown && history < today - first ? history : undefined;
      if (short !== undefined) shortHistories++;
      return { client, id, actual, unknown, reason, short, numerator: unknown ? 0 : numerator };
    });
    const denominator = divisor || 1;
    const rounded = Math.round(expected.reduce((sum, row) => sum + row.numerator, 0) / denominator);
    const extra = rounded - expected.reduce((sum, row) => sum + Math.floor(row.numerator / denominator), 0);
    const winners = new Set(expected.toSorted((a, b) => b.numerator % denominator - a.numerator % denominator)
      .slice(0, extra).map(row => row.id));
    const predictions = expected.map(row => ({ ...row, seconds: row.unknown ? null :
      row.actual + Math.floor(row.numerator / denominator) + Number(winners.has(row.id)) }));
    const actual = forecastMonth(input);
    assert.deepEqual(actual.projects.map(p => [key(p.clientId, p.projectId), p.actualSeconds, p.forecast.seconds,
      p.forecast.status === "preparing" ? p.forecast.reason : undefined, p.historyDays]),
      predictions.map(p => [p.id, p.actual, p.seconds, p.reason, p.short]), "project ledger, case " + trial);
    const sum = (rows: typeof predictions) => rows.some(p => p.unknown) ? null : rows.reduce((n, p) => n + p.seconds!, 0);
    assert.deepEqual(actual.clients.map(c => [c.clientId, c.forecast.seconds]),
      [...new Set(predictions.map(p => p.client))].map(c => [c, sum(predictions.filter(p => p.client === c))]));
    assert.equal(actual.forecast.seconds, sum(predictions), "month ledger, case " + trial);
  }  assert.ok(shortHistories > 500, String(shortHistories));
});
