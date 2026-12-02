import { describe, expect, it } from 'vitest';
import { duePayload, endPayload, liveActivityContentState, startPayload } from '../src/payloads.js';

describe('Live Activity APNs payloads', () => {
  const startAt = new Date('2026-12-03T07:30:00Z');
  const dueAt = new Date('2026-12-03T08:00:00Z');
  const endAt = new Date('2026-12-03T09:00:00Z');

  it('encodes content-state dates as Unix seconds', () => {
    expect(liveActivityContentState(startAt, dueAt, 1)).toEqual({
      startDate: Math.floor(startAt.getTime() / 1000), fireDate: Math.floor(dueAt.getTime() / 1000), frame: 1,
      windowEnd: Math.floor(dueAt.getTime() / 1000) + 20 * 60,
    });
  });

  it('starts in Now state when the configured lead is zero', () => {
    const payload = startPayload({
      timestamp: Math.floor(dueAt.getTime() / 1000), reminderID: 'reminder-123', title: 'Fill gas',
      emoji: ['⛽️'], startAt: dueAt, dueAt, endAt, timeZone: 'UTC',
    });
    expect(payload.aps.event).toBe('start');
    expect(payload.aps.attributes).toEqual({ reminderID: 'reminder-123', title: 'Fill gas', emoji: ['⛽️'] });
    expect(payload.aps['content-state'].frame).toBe(1);
    expect(payload.aps.alert.body).toBe('Now!');
    expect(payload.aps['input-push-token']).toBe(1);
  });

  it('uses the reminder time zone for a lead-time start alert', () => {
    const payload = startPayload({
      timestamp: Math.floor(startAt.getTime() / 1000), reminderID: 'reminder-123', title: 'Fill gas',
      emoji: ['⛽️'], startAt, dueAt, endAt, timeZone: 'America/Los_Angeles',
    });
    expect(payload.aps.alert.body).toBe('Coming up at 12:00 AM');
    expect(payload.aps['content-state'].frame).toBe(0);
  });

  it('keeps the server due alert silent and ends at the supplied timestamp', () => {
    const due = duePayload(1_796_378_400, 'Fill gas', dueAt, startAt);
    expect(due.aps.alert).toEqual({ title: 'Fill gas', body: 'Now!' });
    expect('sound' in due.aps.alert).toBe(false);
    const end = endPayload(1_796_382_000, dueAt, startAt, 'timeout');
    expect(end.aps.event).toBe('end');
    expect(end.aps['dismissal-date']).toBe(1_796_382_000);
  });
});
