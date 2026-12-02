import { config } from './config.js';

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

export function liveActivityContentState(startDate: Date, fireDate: Date, frame: number) {
  // The iOS app must decode these values as Unix seconds (not Swift's default
  // reference-date encoding) as called out in server-spec.md.
  // windowEnd: once due, the app's progress bar fills from fireDate to here,
  // so a due activity keeps visibly moving without the app running.
  const windowMinutes = Math.min(config.PROGRESS_WINDOW_MINUTES, config.GRACE_PERIOD_MINUTES);
  return {
    startDate: seconds(startDate), fireDate: seconds(fireDate), frame,
    windowEnd: seconds(fireDate) + windowMinutes * 60,
  };
}

function reminderTime(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit', timeZone }).format(date);
}

export function startPayload(input: {
  timestamp: number; reminderID: string; title: string; emoji: string[];
  startAt: Date; dueAt: Date; endAt: Date; timeZone: string;
}) {
  const now = input.dueAt.getTime() <= input.timestamp * 1000;
  return { aps: {
    timestamp: input.timestamp,
    event: 'start',
    'attributes-type': 'ReminderActivityAttributes',
    attributes: { reminderID: input.reminderID, title: input.title, emoji: input.emoji },
    'content-state': liveActivityContentState(input.startAt, input.dueAt, now ? 1 : 0),
    'stale-date': seconds(input.endAt),
    'input-push-token': 1,
    alert: { title: input.title, body: now ? 'Now!' : `Coming up at ${reminderTime(input.dueAt, input.timeZone)}` },
  } };
}

export function duePayload(timestamp: number, title: string, dueAt: Date, startAt: Date) {
  return { aps: {
    timestamp,
    event: 'update',
    'content-state': liveActivityContentState(startAt, dueAt, 1),
    alert: { title, body: 'Now!' },
  } };
}

export function endPayload(timestamp: number, dueAt: Date, startAt: Date, _reason: string) {
  return { aps: {
    timestamp,
    event: 'end',
    'dismissal-date': timestamp,
    'content-state': liveActivityContentState(startAt, dueAt, 1),
  } };
}
