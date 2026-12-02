import { DateTime } from 'luxon';

export type Recurrence =
  | { type: 'none' }
  | { type: 'daily' }
  | { type: 'weekly' }
  | { type: 'everyNDays'; n: number };

export interface ReminderSchedule {
  localDateTime: string;
  timeZone: string;
  recurrence: Recurrence;
}

export function effectiveLeadMinutes(requestedMinutes: number, graceMinutes: number): number {
  // ActivityKit's active lifetime is limited to eight hours. Reserve the grace
  // period after due time inside that same limit.
  return Math.min(Math.max(0, requestedMinutes), Math.max(0, 480 - graceMinutes));
}

function localDate(localDateTime: string, timeZone: string): DateTime {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localDateTime);
  if (!match) throw new Error('localDateTime must use YYYY-MM-DDTHH:mm');
  const [, year, month, day, hour, minute] = match;
  const base = { year: Number(year), month: Number(month), day: Number(day), hour: Number(hour), minute: Number(minute) };
  if (!DateTime.now().setZone(timeZone).isValid) throw new Error('Invalid IANA time zone');
  const wallClock = DateTime.fromObject(base, { zone: 'UTC' });
  if (!wallClock.isValid) throw new Error('Invalid local date/time');
  for (let offset = 0; offset <= 180; offset += 1) {
    const target = wallClock.plus({ minutes: offset });
    const requested = {
      year: target.year, month: target.month, day: target.day,
      hour: target.hour, minute: target.minute,
    };
    const candidate = DateTime.fromObject(requested, { zone: timeZone });
    if (candidate.isValid && candidate.year === requested.year && candidate.month === requested.month
      && candidate.day === requested.day && candidate.hour === requested.hour && candidate.minute === requested.minute) {
      return candidate;
    }
  }
  throw new Error('No valid local minute found within three hours');
}

function onLocalDay(day: DateTime, clock: DateTime): DateTime {
  return localDate(`${day.toFormat('yyyy-MM-dd')}T${clock.toFormat('HH:mm')}`, day.zoneName ?? 'UTC');
}

export function validateTimeZone(timeZone: string): boolean {
  return DateTime.now().setZone(timeZone).isValid;
}

export function occurrenceInstant(localDateTime: string, timeZone: string): Date {
  return localDate(localDateTime, timeZone).toUTC().toJSDate();
}

export function nextOccurrence(schedule: ReminderSchedule, after: Date): Date | null {
  const base = localDate(schedule.localDateTime, schedule.timeZone);
  const afterLocal = DateTime.fromJSDate(after, { zone: schedule.timeZone });
  if (schedule.recurrence.type === 'none') return base.toMillis() > after.getTime() ? base.toUTC().toJSDate() : null;

  let candidate = base;
  if (schedule.recurrence.type === 'daily') {
    const days = Math.max(0, Math.floor(afterLocal.startOf('day').diff(base.startOf('day'), 'days').days));
    candidate = onLocalDay(base.startOf('day').plus({ days }), base);
    if (candidate.toMillis() <= after.getTime()) candidate = onLocalDay(base.startOf('day').plus({ days: days + 1 }), base);
  } else if (schedule.recurrence.type === 'weekly') {
    const weeks = Math.max(0, Math.floor(afterLocal.startOf('week').diff(base.startOf('week'), 'weeks').weeks));
    candidate = onLocalDay(base.startOf('week').plus({ weeks }).plus({ days: base.weekday - 1 }), base);
    if (candidate.toMillis() <= after.getTime()) candidate = onLocalDay(base.startOf('week').plus({ weeks: weeks + 1 }).plus({ days: base.weekday - 1 }), base);
  } else {
    const interval = schedule.recurrence.n;
    const elapsedDays = Math.floor(afterLocal.startOf('day').diff(base.startOf('day'), 'days').days);
    const intervals = Math.max(0, Math.floor(elapsedDays / interval));
    candidate = onLocalDay(base.startOf('day').plus({ days: intervals * interval }), base);
    if (candidate.toMillis() <= after.getTime()) candidate = onLocalDay(base.startOf('day').plus({ days: (intervals + 1) * interval }), base);
  }
  return candidate.toUTC().toJSDate();
}
