import assert from "node:assert/strict";
import test from "node:test";
import { findCandidates, findUnregisteredTime, type Candidate, type WorkspaceChoice } from "../candidates/index.ts";

const memberId = "member-self";
const origin = Date.UTC(2026, 1, 2) / 1000;
/** Minutes, or hh:mm:ss text, on a synthetic day. */
const at = (time: number | string) => typeof time === "string" ? `2026-02-02T${time}Z`
  : new Date((origin + time * 60) * 1000).toISOString().replace(".000Z", "Z");
const active = (workspace: string, start: number, end: number) => ({ workspace, start: at(start), end: at(end) });
const entry = (projectId: string | null, start: number, end: number | null, changed = {}) =>
  ({ memberId, projectId, kind: "work", start: at(start), end: end === null ? null : at(end), ...changed });
const project = (workspace: string, projectId: string): WorkspaceChoice => ({ workspace, projectId, excluded: false });
const find = (workspaceIntervals: ReturnType<typeof active>[], { entries = [], workspaces = [], intervals = [], asOf = 1439 }: {
  entries?: ReturnType<typeof entry>[]; workspaces?: WorkspaceChoice[]; intervals?: { start: string; end: string }[]; asOf?: number } = {}) =>
  findCandidates({ memberId, asOf: at(asOf), timeZone: "UTC" }, { intervals, workspaceIntervals, workspaces }, entries);
const minutes = (rows: Candidate[]) => rows.map(row => [(Date.parse(row.start) / 1000 - origin) / 60, (Date.parse(row.end) / 1000 - origin) / 60]);
const registered = ({ projectId, start, end }: Candidate) => ({ memberId, projectId, kind: "work", start, end });

test("devices and workspaces of one project form one group with pauses of up to 30 minutes", () => {
  const rows = [active("app", 60, 70), active("docs", 100, 110), active("app", 65, 75), active("app", 140, 141), active("app", 171.5, 175)];
  const [candidate, later, ...rest] = find(rows, { workspaces: [project("app", "p"), project("docs", "p")] });
  assert.deepEqual(candidate, { start: at(58), end: at(141), seconds: 83 * 60, workspaces: ["app", "docs"], projectId: "p", allocated: false, open: false });
  assert.deepEqual([minutes([later]), later.workspaces, rest], [[[169.5, 175]], ["app"], []]);
  // Without a project each workspace is bridged alone, and its own pause of 65 minutes separates it.
  assert.deepEqual(minutes(find([active("app", 60, 70), active("app", 135, 140)])), [[58, 70], [133, 140]]);
});

test("registered time of any kind is removed from bridged spans", () => {
  const entries = [entry("other", 50, 65), entry(null, 80, 85, { kind: "break" }), entry("other", 90, 95, { billable: false }),
    entry("other", 115, null), entry("other", 70, 75, { memberId: "member-other" })];
  const found = find([active("app", 60, 70), active("app", 95, 120)], { entries });
  assert.deepEqual(minutes(found), [[65, 80], [85, 90], [95, 115]]);
  assert.deepEqual(found.map(row => row.workspaces), [["app"], ["app"], ["app"]]);
  assert.deepEqual(find([active("app", 60, 70)], { entries: [entry("other", 0, 69.1)] }), []); // 54 seconds remain.
});

test("excluded workspaces, the future and everything after the snapshot are left out", () => {
  const rows = [active("app", 60, 70), active("private", 60, 90), active("app", 95, 130), active("app", 110, 120)];
  const excluded = [{ workspace: "private", projectId: "p", excluded: true }];
  assert.deepEqual(minutes(find(rows, { workspaces: excluded, asOf: 100 })), [[58, 100]]);
  assert.deepEqual(minutes(find(rows.slice(0, 1), { workspaces: excluded, asOf: 1439 })), [[58, 70]]);
});

test("a candidate stays open while activity within 30 minutes can extend it", () => {
  const rows = [active("app", 60, 70)];
  const open = (asOf: number, entries: ReturnType<typeof entry>[] = []) => find(rows, { asOf, entries }).map(row => row.open);
  assert.deepEqual([open(70), open(100), open(100 + 1 / 60)], [[true], [true], [false]]);
  // The registered end cannot move any more, whatever follows it.
  assert.deepEqual(open(80, [entry("p", 68, null)]), [false]);
});

test("overlapping groups share a block in proportion to their activity, in order of their start", () => {
  const rows = [active("a", 2, 42), active("b", 10, 30), active("a", 50, 60)];
  const found = find(rows, { asOf: 200 });
  // a is active for 50 minutes and b for 20 in a block of 60.
  assert.deepEqual(found.map(row => [row.seconds, row.workspaces, row.allocated]), [[2571, ["a"], true], [1029, ["b"], true]]);
  assert.deepEqual([found[0].start, found[0].end, found[1].end], [at(0), found[1].start, at(60)]);
  // Spans which only touch keep their observed times.
  const touching = find([active("a", 2, 30), active("b", 32, 40)], { asOf: 200 });
  assert.deepEqual([minutes(touching), touching.map(row => row.allocated)], [[[0, 30], [30, 40]], [false, false]]);
});

test("registering one allocated candidate leaves the others unchanged, in either order", () => {
  const workspaces = [project("a", "A"), project("b", "B"), project("c", "C")];
  const rows = [active("a", 2, 42), active("b", 10, 30), active("c", 25, 60), active("b", 55, 95)];
  const all = find(rows, { workspaces, asOf: 200 });
  assert.deepEqual(all.map(row => row.projectId), ["A", "B", "C"]);
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const entries: ReturnType<typeof registered>[] = [];
    for (const [done, index] of order.entries()) {
      entries.push(registered(all[index]));
      const left = order.slice(done + 1).sort((x, y) => x - y).map(i => all[i]);
      const now = findCandidates({ memberId, asOf: at(200), timeZone: "UTC" }, { intervals: [], workspaceIntervals: rows, workspaces }, entries);
      assert.deepEqual(now, left);
    }
  }
});

test("time registered beyond a share reduces the others in proportion, and only own work counts", () => {
  const workspaces = [project("a", "A"), project("b", "B"), project("c", "C")];
  const rows = [active("a", 2, 32), active("b", 2, 32), active("c", 2, 62)]; // Shares of 60 minutes are 15, 15 and 30.
  const seconds = (entries: ReturnType<typeof entry>[]) => Object.fromEntries(find(rows, { workspaces, entries, asOf: 200 }).map(row => [row.projectId, row.seconds]));
  assert.deepEqual(seconds([]), { A: 930, B: 930, C: 1860 });
  // A registered 35 of 62 minutes. The remaining 27 go to B and C as 1 to 2.
  for (const changed of [{}, { billable: false }]) assert.deepEqual(seconds([entry("A", 27, 62, changed)]), { B: 540, C: 1080 });
  assert.deepEqual(seconds([entry("A", 165, 200)]), { A: 930, B: 930, C: 1860 });
  // Breaks, other projects and time without a project are only subtracted.
  for (const other of [entry("A", 27, 62, { kind: "break" }), entry("D", 27, 62), entry(null, 27, 62)]) {
    assert.deepEqual(seconds([other]), { A: 540, B: 540, C: 540 });
  }
});

test("samples without a workspace keep their result and yield where a workspace covers the same time", () => {
  const sample = (second: number) => ({ start: new Date((origin + second) * 1000).toISOString().replace(".000Z", "Z"),
    end: new Date((origin + second + 1) * 1000).toISOString().replace(".000Z", "Z") });
  const intervals = [sample(10), sample(3600), sample(3660), sample(9000)];
  const entries = [entry("p", 150, 151)];
  const alone = find([], { intervals, entries });
  assert.deepEqual(alone.map(({ start, end }) => ({ start, end })),
    findUnregisteredTime({ memberId, asOf: at(1439) }, intervals, entries).intervals);
  assert.ok(alone.every(row => row.seconds === 1 && !row.open && !row.allocated && !row.workspaces.length && row.projectId === null));
  const mixed = find([active("app", 60.5, 61.5)], { intervals, entries });
  assert.deepEqual(mixed.map(row => [row.seconds, row.workspaces]), [[1, []], [180, ["app"]]]);
});

test("random activity never overlaps, never enters registered time and accounts for every second", () => {
  let seed = 7;
  const random = (limit: number) => (seed = seed * 48271 % 2147483647) % limit;
  for (let round = 0; round < 300; round++) {
    const names = ["a", "b", "c", "d"];
    const workspaces = [project("a", "A"), project("b", "B"), project("c", "A")];
    const rows = Array.from({ length: 1 + random(12) }, () => { const start = random(600); return active(names[random(4)], start, start + 1 + random(90)); });
    const entries = Array.from({ length: random(5) }, () => { const start = random(600); return entry(["A", "B", "D"][random(3)], start, start + 1 + random(60)); });
    const found = find(rows, { workspaces, entries, asOf: 720 });
    const taken = new Uint8Array(900 * 60);
    for (const item of entries) taken.fill(1, (Date.parse(item.start) / 1000 - origin), (Date.parse(item.end!) / 1000 - origin));
    for (const row of found) {
      const start = Date.parse(row.start) / 1000 - origin, end = Date.parse(row.end) / 1000 - origin;
      assert.ok(row.seconds >= 60 && end - start === row.seconds && row.workspaces.length);
      for (let second = Math.max(0, start); second < end; second++) { assert.equal(taken[second], 0); taken[second] = 1; }
    }
    // Every observed second is registered, a candidate, or part of a remainder below one minute.
    const observed = new Uint8Array(taken.length);
    for (const row of rows) observed.fill(1, Date.parse(row.start) / 1000 - origin, Math.min(720 * 60, Date.parse(row.end) / 1000 - origin));
    let missing = 0;
    for (let second = 0; second < observed.length; second++) if (observed[second] && !taken[second]) missing++;
    assert.ok(missing < 60 * (names.length + entries.length * 2), `${missing} seconds in round ${round}`);
    // Registering any project candidate keeps the seconds of the other candidates with a project.
    const own = found.filter(row => row.projectId !== null);
    const blocks = new Set(found.filter(row => row.projectId === null).map(row => row.start));
    if (own.length > 1 && !blocks.size) {
      const chosen = own[random(own.length)];
      const after = find(rows, { workspaces, entries: [...entries, registered(chosen)], asOf: 720 });
      const sums = (list: Candidate[]) => ["A", "B"].map(id => list.filter(row => row.projectId === id).reduce((sum, row) => sum + row.seconds, 0));
      const expected = sums(own);
      expected[chosen.projectId === "A" ? 0 : 1] -= chosen.seconds;
      assert.deepEqual(sums(after), expected, `round ${round}`);
    }
  }
});
