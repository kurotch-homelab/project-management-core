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
  const intervals: DatedInterval[] = [];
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
    if (start < end) intervals.push({ start, end, projectId: entry.projectId });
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

function periodBounds(startDate: Temporal.PlainDate, days: number) {
  const endDateExclusive = startDate.add({ days });
  if (startDate.year < 0 || endDateExclusive.year > 9999) {
    throw new RangeError("Summary period boundaries must have years between 0000 and 9999");
  }
  return {
    startDate: startDate.toString(), endDateExclusive: endDateExclusive.toString(),
    baselineSeconds: days * baselineSecondsPerDay,
  };
}

export function summaryCalendar(context: TimeContext) {
  validateClockSeconds(context.asOf);
  const asOf = parseInstant(context.asOf).toZonedDateTimeISO(context.timeZone);
  const today = asOf.toPlainDate();
  const daysSinceWeekStart = (today.dayOfWeek - isoWeekday[context.weekStartsOn] + 7) % 7;
  return {
    today: periodBounds(today, 1),
    week: periodBounds(today.subtract({ days: daysSinceWeekStart }), 7),
    month: periodBounds(today.with({ day: 1 }), today.daysInMonth),
  };
}

export function summaryRange(calendar: ReturnType<typeof summaryCalendar>) {
  const { week, month } = calendar;
  return {
    startDate: week.startDate < month.startDate ? week.startDate : month.startDate,
    endDateExclusive: week.endDateExclusive > month.endDateExclusive ? week.endDateExclusive : month.endDateExclusive,
  };
}

/** Entries are normalized records from one organization and connection. */
export function summarizeBillableTime(context: TimeContext, entries: readonly TimeEntry[]) {
  const calendar = summaryCalendar(context);
  const rows = billableTimeByDay(context, entries, summaryRange(calendar));
  function summarize(period: typeof calendar.today) {
    const actualSeconds = rows.reduce((sum, row) =>
      row.date >= period.startDate && row.date < period.endDateExclusive ? sum + row.seconds : sum, 0);
    return { ...period, actualSeconds, utilizationPercent: 100 * actualSeconds / period.baselineSeconds };
  }
  return { today: summarize(calendar.today), week: summarize(calendar.week), month: summarize(calendar.month) };
}

type DateRange = { startDate: string; endDateExclusive: string } | { month: string };
interface DatedInterval {
  start: number;
  end: number;
  projectId: string | null;
}

// Work in each constant-offset segment separately. A rollback can revisit a
// date even after the next local day has already begun.
function splitDays(context: TimeContext, range: DateRange, intervals: readonly DatedInterval[]) {
  const start = Temporal.PlainDate.from("month" in range ? range.month + "-01" : range.startDate);
  const end = "month" in range ? start.add({ months: 1 }) : Temporal.PlainDate.from(range.endDateExclusive);
  const snapshot = parseInstant(context.asOf).toZonedDateTimeISO(context.timeZone);
  const cutoff = end.add({ days: 1 }).toZonedDateTime("UTC").withTimeZone(context.timeZone);
  const segments = offsetSegments(start, cutoff.epochMilliseconds < snapshot.epochMilliseconds ? cutoff : snapshot);
  const result: { date: string; projectId: string | null; seconds: number }[] = [];
  for (let day = start; Temporal.PlainDate.compare(day, end) < 0; day = day.add({ days: 1 })) {
    const midnight = day.toZonedDateTime("UTC").epochMilliseconds / 1000;
    const totals = new Map<string | null, number>();
    for (const segment of segments) {
      const from = Math.max(segment.start, midnight - segment.offset);
      const until = Math.min(segment.end, midnight + 86400 - segment.offset);
      if (from >= until) continue;
      for (const interval of intervals) {
        const seconds = Math.min(until, interval.end) - Math.max(from, interval.start);
        if (seconds > 0) totals.set(interval.projectId, (totals.get(interval.projectId) ?? 0) + seconds);
      }
    }
    for (const [projectId, seconds] of totals) result.push({ date: day.toString(), projectId, seconds });
  }
  return result;
}

export function billableTimeByDay(context: TimeContext, entries: readonly TimeEntry[], range: DateRange) {
  validateClockSeconds(context.asOf);
  const asOf = parseInstant(context.asOf).epochMilliseconds / 1000;
  return splitDays(context, range, billableIntervals(entries, context.memberId, asOf));
}

/** Intervals returned by findUnregisteredTime and findCandidates are already disjoint and clipped to the snapshot. */
export function candidateTimeByDay(context: TimeContext, intervals: readonly { start: string; end: string }[], range: DateRange) {
  return splitDays(context, range, intervals.map(({ start, end }) => ({
    start: parseInstant(start).epochMilliseconds / 1000,
    end: parseInstant(end).epochMilliseconds / 1000,
    projectId: null,
  })));
}
