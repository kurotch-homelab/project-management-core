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

const bridgeSeconds = 30 * 60;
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

function workspaceCandidates(context: { memberId: string; asOf: string }, activity: DeviceActivity,
  entries: readonly RegisteredEntry[]): Candidate[] {
  const asOf = epochSecond(context.asOf);
  const groups = groupActivity(asOf, activity.workspaceIntervals ?? [], activity.workspaces ?? []);
  const registered: Span[] = [];
  const ownWork = new Map<string, Span[]>();
  for (const entry of entries) {
    if (entry.memberId !== context.memberId) continue;
    const span: Span = [epochSecond(entry.start), Math.min(asOf, entry.end === null ? asOf : epochSecond(entry.end))];
    if (span[0] >= span[1]) continue;
    registered.push(span);
    if (entry.kind === "work" && entry.projectId !== null) {
      ownWork.set(entry.projectId, [...ownWork.get(entry.projectId) ?? [], span]);
    }
  }
  const taken = union(registered);
  for (const [projectId, spans] of ownWork) ownWork.set(projectId, union(spans));

  // Overlapping spans of different groups form one block. Touching ones stay apart.
  const spans = groups.flatMap(group => union(group.activity.map(([start, end]) => [start, end]), bridgeSeconds)
    .map(([start, end]) => ({ group, start: Math.max(firstSecond, start - leadSeconds), end })));
  spans.sort((a, b) => a.start - b.start || (a.group.key < b.group.key ? -1 : 1));
  const blocks: { start: number; end: number; groups: Set<Group> }[] = [];
  for (const { group, start, end } of spans) {
    const last = blocks.at(-1);
    if (last && start < last.end) {
      last.end = Math.max(last.end, end);
      last.groups.add(group);
    } else blocks.push({ start, end, groups: new Set([group]) });
  }

  const instant = (second: number) => new Date(second * 1000).toISOString().replace(".000Z", "Z");
  const candidates: Candidate[] = [];
  for (const block of blocks) {
    const bounds: Span = [block.start, block.end];
    const free = outside(taken, bounds);
    const unregistered = total(free);
    if (!unregistered) continue;
    const members = [...block.groups];
    const allocated = members.length > 1;
    const shares = allocated ? shareOut(unregistered, members.map(group => ({
      weight: total(within(group.activity, bounds)),
      registered: group.projectId === null ? 0 : total(within(ownWork.get(group.projectId) ?? [], bounds)),
    }))) : [unregistered];
    const seen = ({ workspaces }: Group, range: Span) =>
      [...workspaces].filter(([, active]) => within(active, range).length).map(([name]) => name).sort();
    let piece = 0, position = free[0][0];
    members.forEach((group, index) => {
      for (let left = shares[index]; left > 0;) {
        if (position === free[piece][1]) position = free[++piece][0];
        const start = position, end = Math.min(free[piece][1], start + left);
        position = end;
        left -= end - start;
        if (end - start < minimumSeconds) continue;
        const active = allocated ? [] : seen(group, [start, end]);
        candidates.push({ start: instant(start), end: instant(end), seconds: end - start,
          workspaces: active.length ? active : seen(group, bounds), projectId: group.projectId, allocated,
          open: asOf - end <= bridgeSeconds && asOf - block.end <= bridgeSeconds && (allocated || end === block.end) });
      }
    });
  }
  return candidates;
}

/**
 * Disjoint candidates from samples with and without a workspace, in order of time. Where both cover the same time,
 * the one with the workspace remains. Without any workspace this equals `findUnregisteredTime`.
 */
export function findCandidates(context: { memberId: string; asOf: string }, activity: DeviceActivity,
  entries: readonly RegisteredEntry[]): Candidate[] {
  const candidates = workspaceCandidates(context, activity, entries);
  const covered = candidates.map(({ start, end }) => ({ memberId: context.memberId, start, end }));
  const samples = findUnregisteredTime(context, activity.intervals, [...entries, ...covered]).intervals.map(({ start, end }) => ({
    start, end, seconds: epochSecond(end) - epochSecond(start), workspaces: [], projectId: null, allocated: false, open: false }));
  return [...candidates, ...samples].sort((a, b) => epochSecond(a.start) - epochSecond(b.start));
}
