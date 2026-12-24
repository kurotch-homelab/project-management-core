import { Temporal } from "@js-temporal/polyfill";
import { findUnregisteredTime } from "@project-management/domain/candidates";
import { summaryCalendar, type TimeContext, type TimeEntry } from "@project-management/domain/time";
import type { ScopedActivity } from "./activity.ts";

export function candidateReport(context: TimeContext, activity: ScopedActivity, entries: readonly TimeEntry[]) {
  const calendar = summaryCalendar(context);
  const gaps = findUnregisteredTime(context, activity.intervals, entries).intervals.reverse();
  function period({ startDate, endDateExclusive }: typeof calendar.today) {
    const from = Temporal.PlainDate.from(startDate).toZonedDateTime(context.timeZone).epochMilliseconds;
    const until = Temporal.PlainDate.from(endDateExclusive).toZonedDateTime(context.timeZone).epochMilliseconds;
    const intervals = gaps.flatMap(gap => {
      const start = Math.max(from, Date.parse(gap.start));
      const end = Math.min(until, Date.parse(gap.end));
      return start < end ? [{
        start: Temporal.Instant.fromEpochMilliseconds(start).toString(),
        end: Temporal.Instant.fromEpochMilliseconds(end).toString(), seconds: (end - start) / 1000,
      }] : [];
    });
    return { startDate, endDateExclusive, intervals,
      seconds: activity.status === "unconnected" ? null : intervals.reduce((sum, row) => sum + row.seconds, 0) };
  }
  return { context, status: activity.status, devices: activity.devices,
    periods: { today: period(calendar.today), week: period(calendar.week), month: period(calendar.month) } };
}
