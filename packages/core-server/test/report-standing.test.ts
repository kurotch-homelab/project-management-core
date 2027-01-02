import assert from "node:assert/strict";
import test from "node:test";
import { clientOnDate, type ProjectMembership } from "../projects/membership.ts";
import type { Entries, EntryRef } from "../reports/entries.ts";
import { basisState, holds, materialProject, nameable, type Basis, type Routing } from "../reports/standing.ts";

function random(seed: number) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed);
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value;
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

// The reference keeps one plain table: which client owns a project on each of eight days around the turn of a month.
// It shares nothing with the implementation but the shape of the record.
test("the one check agrees with a plain table of days", () => {
  const next = random(0x3e5a11);
  const pick = <T>(values: readonly T[]) => values[Math.floor(next() * values.length)];
  const days = ["2025-11-28", "2025-11-29", "2025-11-30", "2025-12-01", "2025-12-02", "2025-12-03", "2025-12-04", "2025-12-05"];
  const projects = ["p", "q", "r"], places = ["u", "v", "w"], clients = ["a", "b", null];
  const counts = { held: 0, refused: 0, current: 0, changed: 0 };
  for (let round = 0; round < 30_000; round++) {
    // Mostly the client's, so both answers are common.
    const owner = new Map(projects.map(id => { let now = next() < 0.8 ? "a" : pick(clients); return [id, days.map(() => now = next() < 0.06 ? pick(clients) : now)]; }));
    const memberships = new Map(projects.map(id => {
      const periods: ProjectMembership[] = [];
      owner.get(id)!.forEach((clientId, index) => {
        const last = periods.at(-1);
        if (clientId === null) return;
        if (last && last.clientId === clientId && last.untilExclusive === days[index]) last.untilExclusive = days[index + 1] ?? null;
        else periods.push({ id, clientId, from: days[index], untilExclusive: days[index + 1] ?? null });
      });
      return [id, periods];
    }));
    const assigned = new Map(places.filter(() => next() < 0.95).map(place => [place, { projectId: next() < 0.95 ? pick(projects) : null, excluded: next() < 0.05, version: 1 }]));
    const routing: Routing = { assignments: assigned, memberships, projectVersions: new Map() };
    const span = () => { const from = Math.floor(next() * 7); return days.slice(from, from + (next() < 0.2 ? 2 : 1)); };
    const used = Array.from({ length: Math.floor(next() * 3) }, () => { const place = pick(places); return [place, next() < 0.9 ? assigned.get(place)?.projectId ?? "p" : pick(projects), span()] as [string, string, string[]]; });
    const records = Array.from({ length: Math.floor(next() * 3) }, (_, n): EntryRef => ["r:" + n, pick(projects), span()]);
    const entries = new Map(records.flatMap(([key, projectId, covered]) => next() < 0.04 ? [] : [[key, { projectId: next() < 0.05 ? pick(projects) : projectId, days: next() < 0.05 ? span() : covered }] as const]));
    const months = pick([["2025-11", "2025-12"], ["2025-11", "2025-12"], ["2025-12"]]);
    const needed = pick([["2025-12"], ["2025-11"], ["2025-12"]]);
    const basis: Basis = { format: 3, owner: { issuer: "i", subject: "s", connectionId: "c", organizationId: "o", userId: "u", memberId: "m" }, materials: [], inherited: [], places: used, records, hours: [],
      work: records.map(([, id, covered]) => [id, covered]), reports: [], months: needed, assignments: {}, projects: {}, setting: 1 };

    const on = (project: string | null | undefined, day: string) => project ? owner.get(project)![days.indexOf(day)] : null;
    let client = true, same = true;
    for (const [place, project, covered] of used) for (const day of covered) {
      const now = assigned.get(place);
      const current = now && !now.excluded ? now.projectId : null;
      if (on(current, day) !== "a") client = false;
      if (current !== project) same = false;
      assert.equal(materialProject(place, day, "a", routing), on(current, day) === "a" ? current : null);
      assert.equal(nameable(place, [day], true, "a", routing), on(current, day) === "a");
      assert.equal(nameable(place, [day], false, "a", routing), on(now?.projectId, day) !== "b");
    }
    for (const [, project, covered] of records) for (const day of covered) if (on(project, day) !== "a") client = false;
    for (const [key, project, covered] of records) {
      const now = (entries as Entries).get(key);
      if (!now || now.projectId !== project || now.days.join() !== covered.join()) same = false;
    }
    if (needed.some(month => !months.includes(month))) same = false;
    assert.equal(holds(basis, "a", routing, months, entries), client && same, JSON.stringify({ round, used, records }));
    assert.equal(basisState(basis, "a", routing), client ? "current" : "changed");
    counts[client && same ? "held" : "refused"]++;
    counts[client ? "current" : "changed"]++;
    for (const id of projects) for (const day of days) assert.equal(clientOnDate(memberships.get(id), day), on(id, day));
  }
  assert.ok(Object.values(counts).every(count => count > 3000), JSON.stringify(counts));
  for (const unknown of [null, {}, { format: 2 }]) {
    const routing: Routing = { assignments: new Map(), memberships: new Map(), projectVersions: new Map() };
    assert.equal(holds(unknown, "a", routing, [], new Map()), false);
    assert.equal(basisState(unknown, "a", routing), "unknown");
  }
});
