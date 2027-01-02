import { Temporal } from "@js-temporal/polyfill";

interface Interval {
  start: string;
  end: string;
}

interface RegisteredInterval {
  memberId: string;
  start: string;
  end: string | null;
}

function epochSecond(instant: string): number {
  const format = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d)(?:Z|[+-]\d{2}:\d{2})$/;
  const localTime = format.exec(instant)?.[1];
  const seconds = Date.parse(instant) / 1000;
  // Date.parse can normalize an invalid local date, such as February 30.
  if (!localTime || !Number.isInteger(seconds) ||
      new Date(localTime + "Z").toISOString().slice(0, 19) !== localTime) {
    throw new RangeError("Expected a whole-second timestamp with a UTC offset");
  }
  return seconds;
}

interface Boundary {
  second: number;
  source: string;
  active: number;
  registered: number;
}

function instantAt(boundary: Boundary): string {
  const utc = new Date(boundary.second * 1000).toISOString();
  // An offset can put a four-digit local year outside the four-digit UTC range.
  return /^[+-]/.test(utc) ? boundary.source : utc.replace(".000Z", "Z");
}

/**
 * Find the gaps in the member's registered time covered by any of their devices.
 * Activity is already scoped to that member; entries can span members and clients
 * within the same connection. Intervals are half-open and stop at the snapshot.
 */
export function findUnregisteredTime(
  context: { memberId: string; asOf: string },
  activity: readonly Interval[],
  entries: readonly RegisteredInterval[],
): { intervals: Interval[]; seconds: number } {
  const asOf = epochSecond(context.asOf);
  const boundaries = new Map<number, Boundary>();

  function addBoundary(second: number, source: string, kind: "active" | "registered", delta: number) {
    const changes = boundaries.get(second) ?? { second, source, active: 0, registered: 0 };
    // Choose the same spelling even when devices report an instant in different orders.
    if (source < changes.source) changes.source = source;
    changes[kind] += delta;
    boundaries.set(second, changes);
  }

  function addInterval(start: string, end: string | null, kind: "active" | "registered") {
    const from = epochSecond(start);
    const until = end === null ? asOf : epochSecond(end);
    if (end !== null && until <= from) throw new RangeError("End must be later than start");
    if (from >= asOf) return;
    addBoundary(from, start, kind, 1);
    if (end !== null && until <= asOf) addBoundary(until, end, kind, -1);
    else addBoundary(asOf, context.asOf, kind, -1);
  }

  for (const { start, end } of activity) addInterval(start, end, "active");
  for (const entry of entries) {
    if (entry.memberId === context.memberId) addInterval(entry.start, entry.end, "registered");
  }

  const intervals: Interval[] = [];
  let seconds = 0;
  let active = 0;
  let registered = 0;
  let candidateStart: Boundary | null = null;
  // Applying all starts and ends at once keeps touching intervals continuous.
  for (const boundary of [...boundaries.values()].sort((a, b) => a.second - b.second)) {
    active += boundary.active;
    registered += boundary.registered;
    if (active > 0 && registered === 0) {
      candidateStart ??= boundary;
    } else if (candidateStart !== null) {
      intervals.push({ start: instantAt(candidateStart), end: instantAt(boundary) });
      seconds += boundary.second - candidateStart.second;
      candidateStart = null;
    }
  }
  return { intervals, seconds };
}

export interface WorkspaceInterval extends Interval {
  workspace: string;
}

/** The owner's choice. An excluded workspace is not work, whatever its project. */
export interface WorkspaceChoice {
  workspace: string;
  projectId: string | null;
  excluded: boolean;
}

export interface DeviceActivity {
  /** Samples without a workspace. They are never bridged. */
  intervals: readonly Interval[];
  workspaceIntervals?: readonly WorkspaceInterval[];
  workspaces?: readonly WorkspaceChoice[];
}

interface RegisteredEntry extends RegisteredInterval {
  projectId: string | null;
  kind: string;
}

export interface Candidate extends Interval {
  seconds: number;
  workspaces: string[];
  projectId: string | null;
  /** The time of several groups was shared out, so the position inside the block is not an observation. */
  allocated: boolean;
  /** Later activity can still extend or move it. */
  open: boolean;
}

interface CandidateContext {
  memberId: string;
  asOf: string;
  timeZone: string;
}

/** Pauses up to this length are bridged. A day's result needs the activity this far around it, and no more. */
export const bridgeSeconds = 30 * 60;
const leadSeconds = 2 * 60;
const minimumSeconds = 60;
const firstSecond = Date.parse("0000-01-01T00:00:00Z") / 1000;

/** Half-open seconds. Lists of spans are sorted and disjoint. */
type Span = readonly [start: number, end: number];

function union(spans: Span[], gap = 0): Span[] {
  const result: [number, number][] = [];
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    const last = result.at(-1);
    if (last && start - last[1] <= gap) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** The parts of the spans inside the bounds. */
function within(spans: readonly Span[], [from, until]: Span): Span[] {
  let low = 0, high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle][1] <= from) low = middle + 1;
    else high = middle;
  }
  const result: Span[] = [];
  for (let i = low; i < spans.length && spans[i][0] < until; i++) {
    result.push([Math.max(from, spans[i][0]), Math.min(until, spans[i][1])]);
  }
  return result;
}

function outside(spans: readonly Span[], [from, until]: Span): Span[] {
  const result: Span[] = [];
  let start = from;
  for (const [left, right] of within(spans, [from, until])) {
    if (start < left) result.push([start, left]);
    start = right;
  }
  if (start < until) result.push([start, until]);
  return result;
}

const total = (spans: readonly Span[]) => spans.reduce((sum, [start, end]) => sum + end - start, 0);

interface Group {
  key: string;
  projectId: string | null;
  activity: Span[];
  workspaces: Map<string, Span[]>;
}

function groupActivity(asOf: number, intervals: readonly WorkspaceInterval[], choices: readonly WorkspaceChoice[]): Group[] {
  const byWorkspace = new Map<string, [number, number][]>();
  for (const { start, end, workspace } of intervals) {
    const from = Date.parse(start) / 1000, until = Math.min(asOf, Date.parse(end) / 1000);
    if (!Number.isInteger(from) || !Number.isInteger(until)) throw new RangeError("Expected whole-second UTC timestamps");
    if (from >= until) continue;
    const spans = byWorkspace.get(workspace);
    if (spans) spans.push([from, until]);
    else byWorkspace.set(workspace, [[from, until]]);
  }
  const chosen = new Map(choices.map(choice => [choice.workspace, choice]));
  const groups = new Map<string, Group>();
  for (const [workspace, spans] of byWorkspace) {
    const { projectId = null, excluded = false } = chosen.get(workspace) ?? {};
    if (excluded) continue;
    const key = projectId === null ? "workspace " + workspace : "project " + projectId;
    const group = groups.get(key) ?? { key, projectId, activity: [], workspaces: new Map() };
    groups.set(key, group);
    group.workspaces.set(workspace, union(spans));
  }
  for (const group of groups.values()) group.activity = union([...group.workspaces.values()].flat());
  return [...groups.values()];
}

/**
 * Share the unregistered seconds of a block in proportion to the activity of each group. What a group has already
 * registered in the block counts towards its share, so registering one candidate leaves the others as they were.
 * A group beyond its share gets nothing, and the rest is shared by the others.
 */
function shareOut(unregistered: number, groups: { weight: number; registered: number }[]): number[] {
  let sharing = groups.map((_, index) => index);
  for (;;) {
    const all = sharing.reduce((sum, i) => sum + groups[i].registered, unregistered);
    const weight = sharing.reduce((sum, i) => sum + groups[i].weight, 0);
    const result = groups.map(() => 0);
    let weights = 0, given = 0;
    for (const i of sharing) {
      weights += groups[i].weight;
      const until = Math.round(all * weights / weight);
      result[i] = until - given - groups[i].registered;
      given = until;
    }
    if (result.every(seconds => seconds >= 0)) return result;
    sharing = sharing.filter(i => result[i] >= 0);
  }
}

interface Piece { group: Group; start: number; end: number }
interface Block { start: number; end: number; pieces: Piece[] }

/** Overlapping pieces of different groups form one block. Touching ones stay apart. */
function blocksOf(pieces: Piece[]): Block[] {
  pieces.sort((a, b) => a.start - b.start || (a.group.key < b.group.key ? -1 : 1));
  const blocks: Block[] = [];
  for (const piece of pieces) {
    const last = blocks.at(-1);
    if (last && piece.start < last.end) {
      last.end = Math.max(last.end, piece.end);
      last.pieces.push(piece);
    } else blocks.push({ start: piece.start, end: piece.end, pieces: [piece] });
  }
  return blocks;
}

function dayStarts(timeZone: string) {
  const known = new Map<string, number>();
  function startOf(day: Temporal.PlainDate) {
    const key = day.toString();
    const start = known.get(key) ?? day.toZonedDateTime(timeZone).epochMilliseconds / 1000;
    known.set(key, start);
    return start;
  }
  const dayOf = (second: number) => Temporal.Instant.fromEpochMilliseconds(second * 1000).toZonedDateTimeISO(timeZone).toPlainDate();
  return {
    isStart: (second: number) => startOf(dayOf(second)) === second,
    split([from, until]: Span): Span[] {
      const result: Span[] = [];
      let start = from, day = dayOf(from);
      for (;;) {
        day = day.add({ days: 1 });
        const end = Math.min(until, startOf(day));
        if (start < end) result.push([start, end]);
        if (end === until) return result;
        start = end;
      }
    },
  };
}

function workspaceCandidates(context: CandidateContext, activity: DeviceActivity, entries: readonly RegisteredEntry[]): Candidate[] {
  const asOf = epochSecond(context.asOf);
  const groups = groupActivity(asOf, activity.workspaceIntervals ?? [], activity.workspaces ?? []);
  if (!groups.length) return [];
  const registered: Span[] = [];
  const withoutWork: Span[] = [];
  const work = new Map<string, Span[]>();
  for (const entry of entries) {
    if (entry.memberId !== context.memberId) continue;
    const span: Span = [epochSecond(entry.start), Math.min(asOf, entry.end === null ? asOf : epochSecond(entry.end))];
    if (span[0] >= span[1]) continue;
    registered.push(span);
    if (entry.kind !== "work" || entry.projectId === null) withoutWork.push(span);
    else if (work.has(entry.projectId)) work.get(entry.projectId)!.push(span);
    else work.set(entry.projectId, [span]);
  }
  const taken = union(registered);
  const other = union(withoutWork);
  for (const [projectId, spans] of work) work.set(projectId, union(spans));

  // Bridging and the lead are decided first. Cutting at local midnight then makes each day independent of the
  // activity of other days, however long the activity goes on, so the range of a read cannot change a result.
  const days = dayStarts(context.timeZone);
  const pieces = groups.flatMap(group => union(group.activity.map(([start, end]) => [start, end]), bridgeSeconds)
    .flatMap(([start, end]) => days.split([Math.max(firstSecond, start - leadSeconds), end]))
    .map(([start, end]) => ({ group, start, end })));

  const instant = (second: number) => new Date(second * 1000).toISOString().replace(".000Z", "Z");
  const seen = ({ workspaces }: Group, range: Span) =>
    [...workspaces].filter(([, active]) => within(active, range).length).map(([name]) => name).sort();
  const candidates: Candidate[] = [];
  for (const whole of blocksOf(pieces)) {
    const range: Span = [whole.start, whole.end];
    const projects = new Set(whole.pieces.map(piece => piece.group.projectId));
    // Registrations of anything that takes no part in the block separate what lies before and after them.
    const foreignIn = (span: Span) => [...within(other, span), ...[...work].flatMap(([id, spans]) => projects.has(id) ? [] : within(spans, span))];
    const foreign = union(foreignIn(range));
    const parts = foreign.length ? blocksOf(whole.pieces.flatMap(({ group, start, end }) =>
      outside(foreign, [start, end]).map(([start, end]) => ({ group, start, end })))) : [whole];
    for (const block of parts) {
      const bounds: Span = [block.start, block.end];
      const free = outside(taken, bounds);
      const unregistered = total(free);
      if (!unregistered) continue;
      const members = [...new Set(block.pieces.map(piece => piece.group))];
      const allocated = members.length > 1;
      const weights = members.map(group => total(within(group.activity, bounds)));
      // A part can consist of bridged time only. Its groups share by what they cover.
      const observed = weights.some(seconds => seconds > 0);
      const sharing = members.map((group, index) => ({ group,
        weight: observed ? weights[index] : block.pieces.reduce((sum, piece) => piece.group === group ? sum + piece.end - piece.start : sum, 0),
        registered: group.projectId === null ? 0 : total(within(work.get(group.projectId) ?? [], bounds)),
      })).filter(({ weight }) => weight > 0);
      const shares = shareOut(unregistered, sharing);
      // Whatever follows a midnight or a registration cannot move this end. In a shared block the registrations
      // of its own projects are part of the calculation, and do not fix it.
      const next: Span = [block.end, block.end + 1];
      const fixed = days.isStart(block.end) || (allocated ? foreignIn(next) : within(taken, next)).length > 0;
      let index = 0, position = free[0][0];
      sharing.forEach(({ group }, member) => {
        for (let left = shares[member]; left > 0;) {
          if (position === free[index][1]) position = free[++index][0];
          const start = position, end = Math.min(free[index][1], start + left);
          position = end;
          left -= end - start;
          if (end - start < minimumSeconds) continue;
          const names = [...allocated ? [] : [[start, end] as const], bounds,
            // Bridged time alone. The activity on either side is at most one bridge away.
            [block.start - bridgeSeconds - 1, block.end + bridgeSeconds + 1] as const].map(span => seen(group, span)).find(list => list.length);
          candidates.push({ start: instant(start), end: instant(end), seconds: end - start,
            workspaces: names ?? [], projectId: group.projectId, allocated,
            open: !fixed && asOf - end <= bridgeSeconds && asOf - block.end <= bridgeSeconds && (allocated || end === block.end) });
        }
      });
    }
  }
  return candidates;
}

/**
 * Disjoint candidates from samples with and without a workspace, in order of time. Where both cover the same time,
 * the one with the workspace remains. Without any workspace this equals `findUnregisteredTime`.
 */
export function findCandidates(context: CandidateContext, activity: DeviceActivity,
  entries: readonly RegisteredEntry[]): Candidate[] {
  const candidates = workspaceCandidates(context, activity, entries);
  const covered = candidates.map(({ start, end }) => ({ memberId: context.memberId, start, end }));
  const samples = findUnregisteredTime(context, activity.intervals, [...entries, ...covered]).intervals.map(({ start, end }) => ({
    start, end, seconds: epochSecond(end) - epochSecond(start), workspaces: [], projectId: null, allocated: false, open: false }));
  return [...candidates, ...samples].sort((a, b) => epochSecond(a.start) - epochSecond(b.start));
}
