import { Temporal } from "@js-temporal/polyfill";

const isoWeekday = {
  monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7,
};
const baselineSecondsPerDay = 9 * 60 * 60;

export interface TimeContext {
  memberId: string;
  organizationId: string;
  connectionId: string;
  asOf: string;
  timeZone: string;
  weekStartsOn: keyof typeof isoWeekday;
}

export interface TimeEntry {
  id: string;
  memberId: string;
  projectId: string | null;
  kind: "work" | "break";
  billable?: boolean | null;
  start: string;
  end: string | null;
}

function validateClockSeconds(value: string | null) {
  // Temporal maps second 60 to 59. Check the clock field before parsing or comparing instants.
  if (value !== null && /[T ]\d{2}:?\d{2}:?[6-9]\d/i.test(value)) {
    throw new RangeError("Clock seconds must be between 00 and 59");
  }
}

function parseInstant(value: string) {
  const instant = Temporal.Instant.from(value);
  if (instant.epochNanoseconds % 1_000_000_000n !== 0n) {
    throw new RangeError("Time records require whole-second precision");
  }
  return instant;
}

function sameInstant(a: string | null, b: string | null) {
  return a === b || (a !== null && b !== null && Temporal.Instant.compare(a, b) === 0);
}

function sameEntry(a: TimeEntry, b: TimeEntry) {
  return a.memberId === b.memberId && a.projectId === b.projectId && a.kind === b.kind &&
    (a.billable ?? null) === (b.billable ?? null) && sameInstant(a.start, b.start) && sameInstant(a.end, b.end);
}

function billableIntervals(entries: readonly TimeEntry[], memberId: string, asOf: number) {
  const seen = new Map<string, TimeEntry>();
  const intervals: { start: number; end: number }[] = [];
  for (const entry of entries) {
    validateClockSeconds(entry.start);
    validateClockSeconds(entry.end);
    const previous = seen.get(entry.id);
    if (previous) {
      if (!sameEntry(previous, entry)) throw new RangeError("Conflicting records for the same time entry ID");
      continue;
    }
    seen.set(entry.id, entry);
    if (entry.memberId !== memberId || entry.kind !== "work" || entry.billable !== true) continue;

    const start = parseInstant(entry.start).epochMilliseconds / 1000;
    let end = asOf;
    if (entry.end !== null) {
      const recordedEnd = parseInstant(entry.end).epochMilliseconds / 1000;
      if (recordedEnd <= start) throw new RangeError("An entry must end after it starts");
      end = Math.min(recordedEnd, asOf);
    }
    if (start < end) intervals.push({ start, end });
  }
  return intervals;
}

function offsetSegments(firstDate: Temporal.PlainDate, snapshot: Temporal.ZonedDateTime) {
  // Every UTC offset is shorter than a day. This instant precedes every occurrence of firstDate.
  let start = firstDate.subtract({ days: 1 }).toZonedDateTime("UTC").withTimeZone(snapshot.timeZoneId);
  const segments: { start: number; end: number; offset: number }[] = [];
  while (start.epochMilliseconds < snapshot.epochMilliseconds) {
    const transition = start.getTimeZoneTransition("next");
    const end = transition && transition.epochMilliseconds < snapshot.epochMilliseconds ? transition : snapshot;
    segments.push({
      start: start.epochMilliseconds / 1000,
      end: end.epochMilliseconds / 1000,
      offset: start.offsetNanoseconds / 1_000_000_000,
    });
    start = end;
  }
  return segments;
}

/** Entries are normalized records from one organization and connection. */
export function summarizeBillableTime(context: TimeContext, entries: readonly TimeEntry[]) {
  validateClockSeconds(context.asOf);
  const asOf = parseInstant(context.asOf).toZonedDateTimeISO(context.timeZone);
  const today = asOf.toPlainDate();
  const daysSinceWeekStart = (today.dayOfWeek - isoWeekday[context.weekStartsOn] + 7) % 7;
  const weekStart = today.subtract({ days: daysSinceWeekStart });
  const monthStart = today.with({ day: 1 });
  const firstDate = Temporal.PlainDate.compare(weekStart, monthStart) < 0 ? weekStart : monthStart;
  const segments = offsetSegments(firstDate, asOf);
  const intervals = billableIntervals(entries, context.memberId, asOf.epochMilliseconds / 1000);

  function summarizePeriod(startDate: Temporal.PlainDate, days: number) {
    const endDateExclusive = startDate.add({ days });
    // Encode wall-clock midnights on the same scale, then translate them by each segment's offset.
    const localStart = startDate.toZonedDateTime("UTC").epochMilliseconds / 1000;
    const localEnd = endDateExclusive.toZonedDateTime("UTC").epochMilliseconds / 1000;
    let actualSeconds = 0;
    for (const segment of segments) {
      const start = Math.max(segment.start, localStart - segment.offset);
      const end = Math.min(segment.end, localEnd - segment.offset);
      if (end <= start) continue;
      for (const interval of intervals) {
        actualSeconds += Math.max(0, Math.min(end, interval.end) - Math.max(start, interval.start));
      }
    }
    const baselineSeconds = days * baselineSecondsPerDay;
    return {
      startDate: startDate.toString(),
      endDateExclusive: endDateExclusive.toString(),
      actualSeconds,
      baselineSeconds,
      utilizationPercent: 100 * actualSeconds / baselineSeconds,
    };
  }

  return {
    today: summarizePeriod(today, 1),
    week: summarizePeriod(weekStart, 7),
    month: summarizePeriod(monthStart, today.daysInMonth),
  };
}
