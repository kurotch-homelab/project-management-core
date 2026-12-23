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

function parseInstant(value: string) {
  const instant = Temporal.Instant.from(value);
  if (instant.epochNanoseconds % 1_000_000_000n !== 0n) {
    throw new RangeError("Time records require whole-second precision");
  }
  return instant;
}

function billableIntervals(entries: readonly TimeEntry[], memberId: string, asOf: number) {
  const seen = new Set<string>();
  const intervals: { start: number; end: number }[] = [];
  for (const entry of entries) {
    if (entry.memberId !== memberId || entry.kind !== "work" || entry.billable !== true) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);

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

/** Entries are normalized records from one organization and connection. */
export function summarizeBillableTime(context: TimeContext, entries: readonly TimeEntry[]) {
  const asOf = parseInstant(context.asOf);
  const today = asOf.toZonedDateTimeISO(context.timeZone).toPlainDate();
  const intervals = billableIntervals(entries, context.memberId, asOf.epochMilliseconds / 1000);

  function summarizePeriod(startDate: Temporal.PlainDate, days: number) {
    const endDateExclusive = startDate.add({ days });
    const start = startDate.toZonedDateTime(context.timeZone).epochMilliseconds / 1000;
    const end = endDateExclusive.toZonedDateTime(context.timeZone).epochMilliseconds / 1000;
    let actualSeconds = 0;
    for (const interval of intervals) {
      actualSeconds += Math.max(0, Math.min(end, interval.end) - Math.max(start, interval.start));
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

  const daysSinceWeekStart = (today.dayOfWeek - isoWeekday[context.weekStartsOn] + 7) % 7;
  return {
    today: summarizePeriod(today, 1),
    week: summarizePeriod(today.subtract({ days: daysSinceWeekStart }), 7),
    month: summarizePeriod(today.with({ day: 1 }), today.daysInMonth),
  };
}
