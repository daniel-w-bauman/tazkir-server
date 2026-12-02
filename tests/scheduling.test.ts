import { describe, expect, it } from 'vitest';
import { DateTime } from 'luxon';
import { effectiveLeadMinutes, nextOccurrence, occurrenceInstant, type ReminderSchedule } from '../src/scheduling.js';

describe('occurrence scheduling', () => {
  it('keeps daily reminders at local wall time across a DST transition', () => {
    const schedule: ReminderSchedule = {
      localDateTime: '2024-03-09T08:00', timeZone: 'America/New_York', recurrence: { type: 'daily' },
    };
    const first = occurrenceInstant(schedule.localDateTime, schedule.timeZone);
    const second = nextOccurrence(schedule, first)!;
    expect(DateTime.fromJSDate(second, { zone: schedule.timeZone }).toFormat('yyyy-MM-dd HH:mm')).toBe('2024-03-10 08:00');
    expect((second.getTime() - first.getTime()) / 3_600_000).toBe(23);
  });

  it('moves a nonexistent spring-forward time to the next valid minute', () => {
    const schedule: ReminderSchedule = {
      localDateTime: '2024-03-09T02:30', timeZone: 'America/New_York', recurrence: { type: 'daily' },
    };
    const first = occurrenceInstant(schedule.localDateTime, schedule.timeZone);
    const next = nextOccurrence(schedule, first)!;
    expect(DateTime.fromJSDate(next, { zone: schedule.timeZone }).toFormat('yyyy-MM-dd HH:mm')).toBe('2024-03-10 03:00');
  });

  it('returns the next date for every N days without drifting wall time', () => {
    const schedule: ReminderSchedule = {
      localDateTime: '2026-12-01T08:15', timeZone: 'Asia/Jerusalem', recurrence: { type: 'everyNDays', n: 3 },
    };
    const first = occurrenceInstant(schedule.localDateTime, schedule.timeZone);
    const next = nextOccurrence(schedule, first)!;
    expect(DateTime.fromJSDate(next, { zone: schedule.timeZone }).toFormat('yyyy-MM-dd HH:mm')).toBe('2026-12-04 08:15');
  });

  it('advances every N days across a month boundary', () => {
    const schedule: ReminderSchedule = {
      localDateTime: '2026-12-30T08:15', timeZone: 'UTC', recurrence: { type: 'everyNDays', n: 3 },
    };
    const first = occurrenceInstant(schedule.localDateTime, schedule.timeZone);
    expect(nextOccurrence(schedule, first)?.toISOString()).toBe('2027-01-02T08:15:00.000Z');
  });

  it('selects the next weekly occurrence and returns null for a finished one-shot', () => {
    const weekly: ReminderSchedule = {
      localDateTime: '2026-12-01T08:00', timeZone: 'UTC', recurrence: { type: 'weekly' },
    };
    const after = new Date('2026-12-02T00:00:00Z');
    expect(nextOccurrence(weekly, after)?.toISOString()).toBe('2026-12-08T08:00:00.000Z');
    expect(nextOccurrence({ ...weekly, recurrence: { type: 'none' } }, after)).toBeNull();
  });

  it('rejects invalid calendar dates and time zones', () => {
    expect(() => occurrenceInstant('2026-02-30T08:00', 'UTC')).toThrow();
    expect(() => occurrenceInstant('2026-02-28T08:00', 'Not/AZone')).toThrow();
  });

  it('keeps the full activity lifetime within eight hours including the grace period', () => {
    expect(effectiveLeadMinutes(480, 60)).toBe(420);
    expect(effectiveLeadMinutes(30, 60)).toBe(30);
  });
});
