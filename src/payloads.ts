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
  /** Username of the friend who sent this reminder; omitted for the device's
   * own reminders so their payload stays exactly what older apps get. */
  sender?: string | null;
}) {
  const now = input.dueAt.getTime() <= input.timestamp * 1000;
  const attributes: { reminderID: string; title: string; emoji: string[]; sender?: string } = {
    reminderID: input.reminderID, title: input.title, emoji: input.emoji,
  };
  if (input.sender) attributes.sender = input.sender;
  return { aps: {
    timestamp: input.timestamp,
    event: 'start',
    'attributes-type': 'ReminderActivityAttributes',
    attributes,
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

/** Prefix of the Live Activity `reminderID` for a friend's parade (not a
 * reminder: there's no occurrence, update token or end push for it). */
export const PARADE_ID_PREFIX = 'parade:';

/** Push-to-start for a parade a friend sent: due immediately, no progress
 * window and no stale date, so it stays until the recipient dismisses it
 * (or iOS's own Live Activity lifetime runs out). */
export function paradeStartPayload(input: {
  timestamp: number; paradeID: string; senderUsername: string; emoji: string[];
}) {
  return { aps: {
    timestamp: input.timestamp,
    event: 'start',
    'attributes-type': 'ReminderActivityAttributes',
    attributes: {
      reminderID: `${PARADE_ID_PREFIX}${input.paradeID}`,
      title: `@${input.senderUsername}`,
      emoji: input.emoji,
      sender: input.senderUsername,
    },
    'content-state': { startDate: input.timestamp, fireDate: input.timestamp, frame: 1 },
    alert: { title: `@${input.senderUsername}`, body: `sent you a parade ${input.emoji.join('')}`, sound: 'default' },
  } };
}

export type FriendsPushKind = 'friendRequest' | 'friendAccepted' | 'reminderReceived' | 'parade';

/** A regular notification about friends activity. `content-available` lets
 * the app wake in the background to refresh (pull new reminders, requests). */
export function alertPayload(input: {
  kind: FriendsPushKind; title: string; body: string; data?: Record<string, unknown>;
}) {
  return {
    aps: {
      alert: { title: input.title, body: input.body },
      sound: 'default',
      'content-available': 1,
      'thread-id': 'friends',
    },
    tazkir: { kind: input.kind, ...input.data },
  };
}
