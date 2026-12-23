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
