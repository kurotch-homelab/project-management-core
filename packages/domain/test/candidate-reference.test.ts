import assert from "node:assert/strict";
import test from "node:test";
import { findCandidates, type Candidate, type WorkspaceChoice } from "../candidates/index.ts";

/*
 * The rules of spec/v1 written once more, by painting seconds. It shares no code with the calculation and is slow.
 * Second 0 is 2025-12-31 20:00 in Tokyo, so the year, the month and the day change at second 14400.
 */
const timeZone = "Asia/Tokyo", memberId = "member-self", day = 86400, firstMidnight = 4 * 3600;
const origin = Date.UTC(2025, 11, 31, 11) / 1000;
const at = (second: number) => new Date((origin + second) * 1000).toISOString().replace(".000Z", "Z");
const second = (instant: string) => Date.parse(instant) / 1000 - origin;
const dayOf = (cell: number) => Math.floor((cell - firstMidnight) / day);

interface Work { workspace: string; start: number; end: number }
interface Entry { project: string | null; kind: "work" | "break"; start: number; end: number | null }
interface Case { asOf: number; work: Work[]; entries: Entry[]; choices: WorkspaceChoice[] }
type Row = Omit<Candidate, "start" | "end"> & { start: number; end: number };

function calculate({ asOf, work, entries, choices }: Case): Row[] {
  return findCandidates({ memberId, asOf: at(asOf), timeZone }, { intervals: [], workspaces: choices,
    workspaceIntervals: work.map(({ workspace, start, end }) => ({ workspace, start: at(start), end: at(end) })) },
    entries.map(({ project, kind, start, end }) => ({ memberId, projectId: project, kind, start: at(start), end: end === null ? null : at(end) })))
    .map(row => ({ ...row, start: second(row.start), end: second(row.end) }));
}

function paint({ asOf, work, entries, choices }: Case): Row[] {
  const before = 300; // Cells before second 0, for the lead.
  const cells = asOf + before;
  const blank = () => new Uint8Array(cells + 1);
  const groups = new Map<string, { key: string; project: string | null; raw: Uint8Array; covers: Uint8Array; places: Map<string, Uint8Array> }>();
  for (const { workspace, start, end } of work) {
    const choice = choices.find(item => item.workspace === workspace);
    if (choice?.excluded) continue;
    const project = choice?.projectId ?? null;
    const key = project === null ? "workspace " + workspace : "project " + project;
    if (!groups.has(key)) groups.set(key, { key, project, raw: blank(), covers: blank(), places: new Map() });
    const group = groups.get(key)!;
    if (!group.places.has(workspace)) group.places.set(workspace, blank());
    for (let t = start; t < Math.min(end, asOf); t++) group.raw[t + before] = group.places.get(workspace)![t + before] = 1;
  }
  const all = [...groups.values()].filter(group => group.raw.includes(1)).sort((a, b) => a.key < b.key ? -1 : 1);
  for (const { raw, covers } of all) {
    let last = -Infinity;
    for (let t = 0; t < cells; t++) if (raw[t]) {
      for (let back = t - last <= 1801 ? last : t - 120; back <= t; back++) covers[back] = 1;
      last = t;
    }
  }
  // Each registration paints the project it belongs to, or nobody's.
  const nobody = blank(), anything = blank(), own = new Map<string, Uint8Array>();
  for (const { project, kind, start, end } of entries) {
    const layer = kind === "break" || project === null ? nobody : own.get(project) ?? own.set(project, blank()).get(project)!;
    for (let t = start; t < Math.min(end ?? asOf, asOf); t++) layer[t + before] = anything[t + before] = 1;
  }

  /** Runs of cells in which some group covers both sides of every boundary. */
  function runs(from: number, until: number, blocked: (cell: number) => boolean) {
    const result: [number, number][] = [];
    for (let t = from; t < until; t++) {
      if (blocked(t) || !all.some(group => group.covers[t])) continue;
      const start = t;
      while (t + 1 < until && !blocked(t + 1) && dayOf(t + 1 - before) === dayOf(t - before) && all.some(group => group.covers[t] && group.covers[t + 1])) t++;
      result.push([start, t + 1]);
    }
    return result;
  }
  const count = (layer: Uint8Array | undefined, from: number, until: number) => {
    let sum = 0;
    for (let t = Math.max(0, from); t < Math.min(until, cells); t++) sum += layer?.[t] ?? 0;
    return sum;
  };

  const rows: Row[] = [];
  for (const [from, until] of runs(0, cells, () => false)) {
    const partners = new Set(all.filter(group => count(group.covers, from, until)).map(group => group.project));
    const foreign = (t: number) => Boolean(nobody[t]) || [...own].some(([project, layer]) => !partners.has(project) && layer[t]);
    for (const [start, end] of runs(from, until, foreign)) {
      const members = all.filter(group => count(group.covers, start, end));
      members.sort((a, b) => a.covers.indexOf(1, start) - b.covers.indexOf(1, start) || (a.key < b.key ? -1 : 1));
      const observed = members.some(group => count(group.raw, start, end));
      const weigh = (group: typeof members[number]) => count(observed ? group.raw : group.covers, start, end);
      let sharing = members.filter(group => weigh(group) > 0);
      const registered = (group: typeof members[number]) => group.project === null ? 0 : count(own.get(group.project), start, end);
      const free: number[] = [];
      for (let t = start; t < end; t++) if (!anything[t]) free.push(t);
      if (!free.length) continue;
      let shares: number[];
      for (;;) {
        const pool = free.length + sharing.reduce((sum, group) => sum + registered(group), 0);
        const weight = sharing.reduce((sum, group) => sum + weigh(group), 0);
        const ends = sharing.map((_, i) => Math.round(pool * sharing.slice(0, i + 1).reduce((sum, group) => sum + weigh(group), 0) / weight));
        shares = ends.map((value, i) => value - (ends[i - 1] ?? 0) - registered(sharing[i]));
        if (shares.every(share => share >= 0)) break;
        sharing = sharing.filter((_, i) => shares[i] >= 0);
      }
      const shared = members.length > 1;
      const midnight = dayOf(end - before) !== dayOf(end - 1 - before);
      const settled = midnight || (end < cells && Boolean(shared ? foreign(end) : anything[end]));
      const owners = shares.flatMap((share, i) => Array<number>(share).fill(i));
      for (let i = 0; i < free.length;) {
        let j = i + 1;
        while (j < free.length && free[j] === free[j - 1] + 1 && owners[j] === owners[i]) j++;
        const a = free[i], b = free[j - 1] + 1, group = sharing[owners[i]];
        i = j;
        if (b - a < 60) continue;
        const named = (x: number, y: number) => [...group.places].filter(([, layer]) => count(layer, x, y)).map(([name]) => name).sort();
        const places = [...shared ? [] : [named(a, b)], named(start, end), named(start - 1801, end + 1801)].find(list => list.length)!;
        rows.push({ start: a - before, end: b - before, seconds: b - a, workspaces: places, projectId: group.project, allocated: shared,
          open: !settled && asOf + before - b <= 1800 && asOf + before - end <= 1800 && (shared || b === end) });
      }
    }
  }
  return rows.sort((a, b) => a.start - b.start);
}

function generator(seed: number) {
  const random = (limit: number) => (seed = seed * 48271 % 2147483647) % limit;
  return { random, pick: <T>(items: readonly T[]) => items[random(items.length)] };
}
const choices: WorkspaceChoice[] = [{ workspace: "a", projectId: "A", excluded: false }, { workspace: "b", projectId: "B", excluded: false },
  { workspace: "a2", projectId: "A", excluded: false }, { workspace: "c", projectId: "C", excluded: false }, { workspace: "private", projectId: "B", excluded: true }];
const places = ["a", "b", "a2", "c", "private", "loose", "other"];

test("a break that separates two projects leaves each its own time", () => {
  const shift = 14400 - 600; // 23:50 on the last day of the year.
  const rows = calculate({ asOf: shift + 1263, choices: choices.slice(0, 2), entries: [{ project: null, kind: "break", start: shift + 754, end: shift + 1105 }],
    work: [{ workspace: "a", start: shift + 120, end: shift + 1031 }, { workspace: "b", start: shift + 971, end: shift + 1213 }] });
  const brief = rows.map(row => [row.start - shift, row.end - shift, row.projectId, row.allocated, row.open]);
  // The first time reaches over midnight at 600, so it is listed for each day.
  assert.deepEqual(brief, [[0, 600, "A", false, false], [600, 754, "A", false, false], [1105, 1213, "B", false, true]]);
  const noon = 30000;
  const sameDay = calculate({ asOf: noon + 1263, choices: choices.slice(0, 2), entries: [{ project: null, kind: "break", start: noon + 754, end: noon + 1105 }],
    work: [{ workspace: "a", start: noon + 120, end: noon + 1031 }, { workspace: "b", start: noon + 971, end: noon + 1213 }] });
  assert.deepEqual(sameDay.map(row => [row.start - noon, row.end - noon, row.projectId, row.allocated, row.open]),
    [[0, 754, "A", false, false], [1105, 1213, "B", false, true]]);
});

test("the calculation agrees with the painted rules on random days", () => {
  const { random, pick } = generator(20260101);
  let shared = 0, open = 0, cut = 0;
  for (let round = 0; round < 1200; round++) {
    // Times around midnight and short pauses meet the edges of the rules more often than an even spread would.
    const from = pick([0, 9000, 12000, 20000]), width = pick([4000, 9000, 16000]);
    const moment = () => random(4) ? from + random(width) : pick([firstMidnight, firstMidnight - 1, firstMidnight + 120, firstMidnight - 1800, from + 600 * random(20)]);
    const spell = (longest: number) => { const start = moment(); return { start, end: start + 1 + random(longest) }; };
    const sample: Case = { asOf: from + width + random(2500) - 1200, choices: choices.slice(0, 1 + random(5)),
      work: Array.from({ length: 1 + random(9) }, () => ({ workspace: pick(places), ...spell(pick([90, 1500, 5000])) })),
      entries: Array.from({ length: random(6) }, () => {
        const { start, end } = spell(pick([120, 2000, 4000]));
        return { project: pick([null, "A", "A", "B", "C", "D"]), kind: pick(["work", "work", "break"] as const), start, end: random(8) ? end : null };
      }) };
    sample.asOf = Math.max(sample.asOf, 600);
    // Meet every limit exactly, and one second beyond it.
    for (let i = random(3); i > 0; i--) {
      const start = pick(sample.work).end + pick([0, 1799, 1800, 1801, 120]);
      sample.work.push({ workspace: pick(places), start, end: start + pick([1, 60, 900]) });
    }
    if (!random(3)) sample.asOf = Math.max(600, pick(sample.work).end + pick([0, 1800, 1801]));
    const expected = paint(sample);
    assert.deepEqual(calculate(sample), expected, `round ${round}: ${JSON.stringify(sample)}`);
    shared += expected.filter(row => row.allocated).length;
    open += expected.filter(row => row.open).length;
    cut += expected.filter(row => row.end === firstMidnight).length;
  }
  assert.ok(shared > 300 && open > 100 && cut > 50, `${shared} shared, ${open} open, ${cut} cut at midnight`);
});

test("registering the candidates of projects in any order keeps the others", () => {
  const { random, pick } = generator(77);
  let compared = 0;
  for (let round = 0; round < 400; round++) {
    const spell = (longest: number) => { const start = 9000 + random(14000); return { start, end: start + 60 + random(longest) }; };
    const sample: Case = { asOf: 90000, choices,
      work: Array.from({ length: 3 + random(6) }, () => ({ workspace: pick(places.slice(0, 5)), ...spell(4000) })),
      entries: Array.from({ length: random(4) }, () => ({ project: pick([null, "A", "B", "D"]), kind: pick(["work", "break"] as const), ...spell(2000) })) };
    const sums = (rows: Row[]) => ["A", "B", "C"].map(id => rows.filter(row => row.projectId === id).reduce((sum, row) => sum + row.seconds, 0));
    let left = calculate(sample);
    while (left.length) {
      const chosen = left[random(left.length)];
      sample.entries.push({ project: chosen.projectId, kind: "work", start: chosen.start, end: chosen.end });
      const rest = calculate(sample);
      assert.deepEqual(sums(rest), sums(left.filter(row => row !== chosen)), `round ${round}`);
      left = rest;
      compared++;
    }
  }
  assert.ok(compared > 800);
});

test("the range of a read never changes a day, however long the activity goes on", () => {
  const { random, pick } = generator(4242);
  for (let round = 0; round < 250; round++) {
    const days = 9;
    const work: Work[] = [];
    // Two projects work on without a pause of more than 30 minutes, so everything hangs together.
    for (const workspace of ["a", "b"]) {
      for (let t = random(20000); t < days * day;) {
        const end = t + 1 + random(pick([3000, 40000, 86400]));
        work.push({ workspace, start: t, end });
        t = end + random(pick([1, 1801, 1802, 5000]));
      }
    }
    const entries: Entry[] = Array.from({ length: random(20) }, () => { const start = random(days * day); return { project: pick([null, "A", "B", "D"]), kind: "work" as const, start, end: start + 1 + random(9000) }; });
    const whole: Case = { asOf: days * day, choices, work, entries };
    const expected = calculate(whole);
    for (let tries = 0; tries < 4; tries++) {
      const first = random(days - 1), last = first + 1 + random(days - 1 - first);
      const from = firstMidnight + (first - 1) * day, until = firstMidnight + (last - 1) * day;
      // What the server reads: everything that touches the days or lies within one bridge of them.
      const part = { ...whole, work: work.filter(row => row.end >= from - 1801 && row.start <= until + 1801) };
      const inside = (rows: Row[]) => rows.filter(row => row.start >= from && row.end <= until);
      assert.deepEqual(inside(calculate(part)), inside(expected), `round ${round}, days ${first} to ${last}`);
      assert.ok(calculate(part).every(row => row.end <= from || row.start >= from && row.end <= until || row.start >= until), "no candidate crosses a day");
    }
  }
});
