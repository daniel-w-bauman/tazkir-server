import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { pool } from './db.js';
import {
  HttpError, authenticate, parse, requireDevice, uuid, validateTimezone, type AuthenticatedRequest,
} from './http.js';
import { upsertReminder, type ReminderBody } from './reminders.js';
import { nextOccurrence, type ReminderSchedule } from './scheduling.js';
import { isDeadToken, sendAlertPush, sendLiveActivityPush, type ApnsEnvironment, type ApnsResult } from './apns.js';
import { alertPayload, paradeStartPayload, type FriendsPushKind } from './payloads.js';

// Friends mode (friends-plan.md in the app repo). Every route here is new;
// none of the endpoints older apps use change.

const USERNAME_PATTERN = /^[a-z0-9_.]{3,20}$/;
const RESERVED_USERNAMES = new Set(['admin', 'tazkir', 'support', 'root', 'me', 'system']);

/** Parades: at most one per sender→recipient pair every few seconds and a
 * bounded number per hour (iOS also budgets push-to-start activities). */
export const PARADE_MIN_INTERVAL_SECONDS = 5;
export const PARADE_HOURLY_LIMIT = 30;
export const FRIEND_REMINDER_DAILY_LIMIT = 30;
/** A parade that APNs can't deliver within this long is dropped. */
const PARADE_EXPIRATION_SECONDS = 60 * 60;
const ALERT_EXPIRATION_SECONDS = 24 * 60 * 60;

const tokenSchema = z.object({ token: z.string().regex(/^(?:[a-fA-F0-9]{32,512})$/) });
const timeZoneSchema = z.object({ timeZone: z.string().min(1).max(100) });
const usernameBody = z.object({ username: z.string().min(1).max(64) });
const emojiList = z.array(
  z.string().min(1).max(16).regex(/\p{Extended_Pictographic}|\p{Regional_Indicator}/u, 'each entry must be an emoji'),
).min(1).max(8);
const sendReminderSchema = z.object({
  title: z.string().trim().min(1).max(256),
  localDateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  recurrence: z.discriminatedUnion('type', [
    z.object({ type: z.literal('none') }),
    z.object({ type: z.literal('daily') }),
    z.object({ type: z.literal('weekly') }),
    z.object({ type: z.literal('everyNDays'), n: z.number().int().min(1).max(365) }),
  ]),
  emoji: z.array(z.string().min(1).max(16)).max(8).default([]),
});
const paradeSchema = z.object({ emoji: emojiList });
const ackSchema = z.object({ ids: z.array(uuid).min(1).max(100) });

type User = { id: string; username: string; device_id: string };
type DeviceTokens = {
  id: string; apns_environment: ApnsEnvironment; push_to_start_token: string | null; apns_token: string | null;
  time_zone: string;
};

export function normalizeUsername(raw: string): string {
  return raw.trim().replace(/^@/, '').toLowerCase();
}

export function isValidUsername(username: string): boolean {
  return USERNAME_PATTERN.test(username) && !RESERVED_USERNAMES.has(username);
}

async function userForDevice(deviceId: string): Promise<User | null> {
  const result = await pool.query<User>('SELECT id,username,device_id FROM users WHERE device_id=$1', [deviceId]);
  return result.rows[0] ?? null;
}

async function requireUser(request: FastifyRequest): Promise<User> {
  const deviceId = await requireDevice(request as AuthenticatedRequest);
  const user = await userForDevice(deviceId);
  if (!user) throw new HttpError(403, 'username_required');
  return user;
}

async function requireDeviceParam(request: FastifyRequest): Promise<string> {
  const { deviceId } = parse(z.object({ deviceId: uuid }), request.params);
  const device = await requireDevice(request as AuthenticatedRequest);
  if (device !== deviceId) throw new HttpError(403, 'Device does not match credentials');
  return deviceId;
}

/** The accepted friend `userId` of `me`, with their device, or 403. */
async function requireFriend(me: User, userId: string): Promise<User & DeviceTokens> {
  const result = await pool.query<User & DeviceTokens>(
    `SELECT u.id,u.username,u.device_id,d.apns_environment,d.push_to_start_token,d.apns_token,d.time_zone
     FROM friendships f
     JOIN users u ON u.id=$2
     JOIN devices d ON d.id=u.device_id
     WHERE f.status='accepted'
       AND ((f.requester_id=$1 AND f.addressee_id=$2) OR (f.requester_id=$2 AND f.addressee_id=$1))`,
    [me.id, userId],
  );
  if (!result.rows[0]) throw new HttpError(403, 'not_friends');
  return result.rows[0];
}

async function logPush(kind: 'parade' | 'alert', result: ApnsResult | null, status: string, reason?: string): Promise<void> {
  console.log(JSON.stringify({ msg: 'push', kind, status,
    apnsStatus: result && !result.ok ? result.status : result ? 200 : null,
    reason: reason ?? (result && !result.ok ? result.reason : undefined) }));
  await pool.query(
    'INSERT INTO push_log (occurrence_id,kind,apns_id,status,reason) VALUES (NULL,$1,$2,$3,$4)',
    [kind, result?.ok ? result.apnsId : null, status, (reason ?? (result && !result.ok ? result.reason : null))?.slice(0, 128) ?? null],
  );
}

/** Best-effort alert push to a user's device. Never throws: every friends
 * action is fire and forget, so a push failure must not fail the request. */
async function notifyUser(userId: string, kind: FriendsPushKind, title: string, body: string, data: Record<string, unknown> = {}): Promise<ApnsResult | null> {
  try {
    const result = await pool.query<DeviceTokens>(
      `SELECT d.id,d.apns_environment,d.push_to_start_token,d.apns_token,d.time_zone
       FROM users u JOIN devices d ON d.id=u.device_id WHERE u.id=$1`, [userId],
    );
    const device = result.rows[0];
    if (!device?.apns_token) {
      await logPush('alert', null, 'skipped', 'apns_token_missing');
      return null;
    }
    const sent = await sendAlertPush(device.apns_environment, device.apns_token,
      alertPayload({ kind, title, body, data }), Math.floor(Date.now() / 1000) + ALERT_EXPIRATION_SECONDS);
    await logPush('alert', sent, sent.ok ? 'sent' : 'failed');
    if (isDeadToken(sent)) {
      await pool.query('UPDATE devices SET apns_token=NULL,apns_token_updated_at=now() WHERE id=$1 AND apns_token=$2',
        [device.id, device.apns_token]);
    }
    return sent;
  } catch (error) {
    console.error('Alert push failed', error);
    return null;
  }
}

/** Rate limiting keyed by the caller's bearer secret rather than IP. */
function perDevice(max: number, timeWindow: string) {
  return { rateLimit: { max, timeWindow, keyGenerator: (request: FastifyRequest) => request.headers.authorization ?? request.ip } };
}

function formatDue(dueAt: Date, timeZone: string): string {
  const due = DateTime.fromJSDate(dueAt, { zone: timeZone });
  const today = DateTime.now().setZone(timeZone);
  const time = due.toFormat('h:mm a');
  if (due.hasSame(today, 'day')) return `today at ${time}`;
  if (due.hasSame(today.plus({ days: 1 }), 'day')) return `tomorrow at ${time}`;
  return `${due.toFormat('MMM d')} at ${time}`;
}

export function registerFriendRoutes(app: FastifyInstance): void {
  // MARK: Device tokens / time zone

  app.put('/v1/devices/:deviceId/apns-token', { preHandler: authenticate }, async (request, reply) => {
    const deviceId = await requireDeviceParam(request);
    const { token } = parse(tokenSchema, request.body);
    await pool.query('UPDATE devices SET apns_token=$1,apns_token_updated_at=now() WHERE id=$2', [token.toLowerCase(), deviceId]);
    return reply.code(204).send();
  });

  // Keeps the device's zone current: a reminder a friend sends uses it.
  app.put('/v1/devices/:deviceId/time-zone', { preHandler: authenticate }, async (request, reply) => {
    const deviceId = await requireDeviceParam(request);
    const { timeZone } = parse(timeZoneSchema, request.body);
    validateTimezone(timeZone);
    await pool.query('UPDATE devices SET time_zone=$1 WHERE id=$2', [timeZone, deviceId]);
    return reply.code(204).send();
  });

  // MARK: Username

  app.get('/v1/me', { preHandler: authenticate }, async (request) => {
    const user = await userForDevice(await requireDevice(request as AuthenticatedRequest));
    return { userId: user?.id ?? null, username: user?.username ?? null };
  });

  app.put('/v1/me/username', { preHandler: authenticate, config: perDevice(30, '1 hour') }, async (request) => {
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const username = normalizeUsername(parse(usernameBody, request.body).username);
    if (!isValidUsername(username)) throw new HttpError(400, 'invalid_username');
    try {
      const result = await pool.query<User>(
        `INSERT INTO users (id,device_id,username) VALUES ($1,$2,$3)
         ON CONFLICT (device_id) DO UPDATE SET username=EXCLUDED.username,updated_at=now()
         RETURNING id,username,device_id`,
        [randomUUID(), deviceId, username],
      );
      return { userId: result.rows[0].id, username: result.rows[0].username };
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
        throw new HttpError(409, 'username_taken');
      }
      throw error;
    }
  });

  app.get('/v1/usernames/:username', { preHandler: authenticate, config: perDevice(60, '1 minute') }, async (request, reply) => {
    const { username: raw } = parse(z.object({ username: z.string().min(1).max(64) }), request.params);
    const username = normalizeUsername(raw);
    if (!isValidUsername(username)) throw new HttpError(400, 'invalid_username');
    const result = await pool.query('SELECT 1 FROM users WHERE username=$1', [username]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Not found' });
    return { exists: true, username };
  });

  // MARK: Friends

  app.get('/v1/friends', { preHandler: authenticate }, async (request) => {
    const me = await requireUser(request);
    const result = await pool.query<{
      id: string; status: 'pending' | 'accepted'; requester_id: string; created_at: Date; responded_at: Date | null;
      other_id: string; other_username: string; other_time_zone: string;
    }>(
      `SELECT f.id,f.status,f.requester_id,f.created_at,f.responded_at,
         u.id AS other_id,u.username AS other_username,d.time_zone AS other_time_zone
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.requester_id=$1 THEN f.addressee_id ELSE f.requester_id END
       JOIN devices d ON d.id=u.device_id
       WHERE f.requester_id=$1 OR f.addressee_id=$1
       ORDER BY u.username`,
      [me.id],
    );
    const rows = result.rows;
    return {
      me: { userId: me.id, username: me.username },
      friends: rows.filter((row) => row.status === 'accepted').map((row) => ({
        userId: row.other_id, username: row.other_username, timeZone: row.other_time_zone,
        since: (row.responded_at ?? row.created_at).toISOString(),
      })),
      incoming: rows.filter((row) => row.status === 'pending' && row.requester_id !== me.id).map((row) => ({
        requestId: row.id, userId: row.other_id, username: row.other_username, createdAt: row.created_at.toISOString(),
      })),
      outgoing: rows.filter((row) => row.status === 'pending' && row.requester_id === me.id).map((row) => ({
        requestId: row.id, userId: row.other_id, username: row.other_username, createdAt: row.created_at.toISOString(),
      })),
    };
  });

  app.post('/v1/friend-requests', { preHandler: authenticate, config: perDevice(30, '1 hour') }, async (request, reply) => {
    const me = await requireUser(request);
    const username = normalizeUsername(parse(usernameBody, request.body).username);
    if (username === me.username) throw new HttpError(400, 'cannot_friend_self');
    const target = isValidUsername(username)
      ? (await pool.query<User>('SELECT id,username,device_id FROM users WHERE username=$1', [username])).rows[0]
      : undefined;
    if (!target) throw new HttpError(404, 'user_not_found');

    const client = await pool.connect();
    let outcome: { status: 'pending' | 'accepted'; requestId: string };
    try {
      await client.query('BEGIN');
      const pairKey = [me.id, target.id].sort().join(':');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [pairKey]);
      const existing = await client.query<{ id: string; status: string; requester_id: string }>(
        `SELECT id,status,requester_id FROM friendships
         WHERE (requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1) FOR UPDATE`,
        [me.id, target.id],
      );
      const row = existing.rows[0];
      if (row?.status === 'accepted') throw new HttpError(409, 'already_friends');
      if (row && row.requester_id === me.id) throw new HttpError(409, 'already_requested');
      if (row) {
        // They already asked us: asking back accepts.
        await client.query("UPDATE friendships SET status='accepted',responded_at=now() WHERE id=$1", [row.id]);
        outcome = { status: 'accepted', requestId: row.id };
      } else {
        const id = randomUUID();
        await client.query("INSERT INTO friendships (id,requester_id,addressee_id,status) VALUES ($1,$2,$3,'pending')",
          [id, me.id, target.id]);
        outcome = { status: 'pending', requestId: id };
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }

    if (outcome.status === 'accepted') {
      await notifyUser(target.id, 'friendAccepted', `@${me.username} is now your friend`, 'Send them a parade 🎉', { userId: me.id });
    } else {
      await notifyUser(target.id, 'friendRequest', `@${me.username} wants to be friends`, 'Open Tazkir to accept.',
        { requestId: outcome.requestId, userId: me.id });
    }
    return reply.code(201).send(outcome);
  });

  app.post('/v1/friend-requests/:requestId/accept', { preHandler: authenticate }, async (request, reply) => {
    const me = await requireUser(request);
    const { requestId } = parse(z.object({ requestId: uuid }), request.params);
    const result = await pool.query<{ requester_id: string; status: string }>(
      `WITH prior AS (SELECT id,status FROM friendships WHERE id=$1 AND addressee_id=$2 FOR UPDATE)
       UPDATE friendships f SET status='accepted',responded_at=COALESCE(f.responded_at,now())
       FROM prior WHERE f.id=prior.id RETURNING f.requester_id,prior.status`,
      [requestId, me.id],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, 'request_not_found');
    if (row.status === 'pending') {
      await notifyUser(row.requester_id, 'friendAccepted', `@${me.username} accepted your friend request`,
        'Send them a parade 🎉', { userId: me.id });
    }
    return reply.code(204).send();
  });

  // The addressee declines, or the requester cancels. Silent.
  app.delete('/v1/friend-requests/:requestId', { preHandler: authenticate }, async (request, reply) => {
    const me = await requireUser(request);
    const { requestId } = parse(z.object({ requestId: uuid }), request.params);
    const result = await pool.query(
      "DELETE FROM friendships WHERE id=$1 AND status='pending' AND (requester_id=$2 OR addressee_id=$2)",
      [requestId, me.id],
    );
    if (!result.rowCount) throw new HttpError(404, 'request_not_found');
    return reply.code(204).send();
  });

  // Unfriend. Reminders they already sent stay with the recipient. Silent.
  app.delete('/v1/friends/:userId', { preHandler: authenticate }, async (request, reply) => {
    const me = await requireUser(request);
    const { userId } = parse(z.object({ userId: uuid }), request.params);
    const result = await pool.query(
      `DELETE FROM friendships WHERE status='accepted'
       AND ((requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1))`,
      [me.id, userId],
    );
    if (!result.rowCount) throw new HttpError(404, 'not_friends');
    return reply.code(204).send();
  });

  // MARK: Reminders for a friend

  app.post('/v1/friends/:userId/reminders', { preHandler: authenticate }, async (request, reply) => {
    const me = await requireUser(request);
    const { userId } = parse(z.object({ userId: uuid }), request.params);
    const input = parse(sendReminderSchema, request.body);
    const friend = await requireFriend(me, userId);

    const sentToday = await pool.query<{ count: string }>(
      `SELECT count(*) FROM reminders WHERE sender_user_id=$1 AND device_id=$2 AND created_at > now() - interval '1 day'`,
      [me.id, friend.device_id],
    );
    if (Number(sentToday.rows[0].count) >= FRIEND_REMINDER_DAILY_LIMIT) {
      return reply.code(429).send({ error: 'too_many_reminders', retryAfter: 60 * 60 });
    }

    // Wall-clock time in the *recipient's* zone.
    const body: ReminderBody = {
      title: input.title,
      localDateTime: input.localDateTime,
      timeZone: friend.time_zone,
      recurrence: input.recurrence,
      isActive: true,
      liveActivity: { bundledID: 'parade', style: 'parade', emoji: input.emoji, leadMinutes: 0 },
    };
    let dueAt: Date | null;
    try { dueAt = nextOccurrence(body as ReminderSchedule, new Date()); }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid schedule'); }
    if (!dueAt) throw new HttpError(400, 'time_in_past');

    const reminderId = randomUUID();
    await upsertReminder(friend.device_id, reminderId, body, { userId: me.id, username: me.username });
    await notifyUser(friend.id, 'reminderReceived', `@${me.username} sent you a reminder`,
      `${input.title} · ${formatDue(dueAt, friend.time_zone)}`, { reminderId });
    return reply.code(201).send({ reminderId });
  });

  // Reminders friends sent to this device that its app hasn't pulled yet.
  app.get('/v1/inbox/reminders', { preHandler: authenticate }, async (request) => {
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const result = await pool.query<{
      id: string; title: string; local_date_time: string; time_zone: string; recurrence_type: string;
      recurrence_n: number | null; emoji: string[]; sender_username: string; created_at: Date;
    }>(
      `SELECT id,title,to_char(local_date_time,'YYYY-MM-DD"T"HH24:MI') AS local_date_time,time_zone,
         recurrence_type,recurrence_n,emoji,sender_username,created_at
       FROM reminders
       WHERE device_id=$1 AND sender_username IS NOT NULL AND received_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at`,
      [deviceId],
    );
    return {
      reminders: result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        localDateTime: row.local_date_time,
        timeZone: row.time_zone,
        recurrence: row.recurrence_type === 'everyNDays'
          ? { type: 'everyNDays', n: row.recurrence_n }
          : { type: row.recurrence_type },
        emoji: row.emoji,
        senderUsername: row.sender_username,
        createdAt: row.created_at.toISOString(),
      })),
    };
  });

  app.post('/v1/inbox/reminders/ack', { preHandler: authenticate }, async (request, reply) => {
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const { ids } = parse(ackSchema, request.body);
    await pool.query(
      'UPDATE reminders SET received_at=now() WHERE device_id=$1 AND id = ANY($2::uuid[]) AND received_at IS NULL',
      [deviceId, ids],
    );
    return reply.code(204).send();
  });

  // MARK: Parades

  app.post('/v1/friends/:userId/parades', { preHandler: authenticate }, async (request, reply) => {
    const me = await requireUser(request);
    const { userId } = parse(z.object({ userId: uuid }), request.params);
    const { emoji } = parse(paradeSchema, request.body);
    const friend = await requireFriend(me, userId);

    const paradeId = randomUUID();
    const client = await pool.connect();
    let retryAfter = 0;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`parade:${me.id}:${friend.id}`]);
      const recent = await client.query<{ last: Date | null; hour_count: string }>(
        `SELECT max(created_at) AS last, count(*) FILTER (WHERE created_at > now() - interval '1 hour') AS hour_count
         FROM parades WHERE sender_user_id=$1 AND recipient_user_id=$2 AND created_at > now() - interval '1 hour'`,
        [me.id, friend.id],
      );
      const { last, hour_count: hourCount } = recent.rows[0];
      const sinceLast = last ? (Date.now() - new Date(last).getTime()) / 1000 : Infinity;
      if (sinceLast < PARADE_MIN_INTERVAL_SECONDS) {
        retryAfter = Math.ceil(PARADE_MIN_INTERVAL_SECONDS - sinceLast);
      } else if (Number(hourCount) >= PARADE_HOURLY_LIMIT) {
        retryAfter = 60 * 10;
      } else {
        await client.query(
          "INSERT INTO parades (id,sender_user_id,recipient_user_id,emoji,delivery) VALUES ($1,$2,$3,$4,'failed')",
          [paradeId, me.id, friend.id, JSON.stringify(emoji)],
        );
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    if (retryAfter > 0) return reply.code(429).send({ error: 'too_many_parades', retryAfter });

    let delivery: 'liveactivity' | 'alert' | 'failed' = 'failed';
    if (friend.push_to_start_token) {
      const timestamp = Math.floor(Date.now() / 1000);
      const result = await sendLiveActivityPush(friend.apns_environment, friend.push_to_start_token,
        paradeStartPayload({ timestamp, paradeID: paradeId, senderUsername: me.username, emoji }),
        timestamp + PARADE_EXPIRATION_SECONDS);
      await logPush('parade', result, result.ok ? 'sent' : 'failed');
      if (result.ok) delivery = 'liveactivity';
      else if (isDeadToken(result)) {
        await pool.query('UPDATE devices SET push_to_start_token=NULL,token_updated_at=now() WHERE id=$1 AND push_to_start_token=$2',
          [friend.device_id, friend.push_to_start_token]);
      }
    } else {
      await logPush('parade', null, 'skipped', 'push_to_start_token_missing');
    }
    if (delivery === 'failed') {
      // No Live Activity (old iOS, Live Activities off, no token yet): a
      // regular notification the app turns into an in-app parade.
      const alert = await notifyUser(friend.id, 'parade', `@${me.username}`, `sent you a parade ${emoji.join('')}`,
        { paradeId, emoji, sender: me.username });
      if (alert?.ok) delivery = 'alert';
    }
    await pool.query('UPDATE parades SET delivery=$2 WHERE id=$1', [paradeId, delivery]);
    return reply.code(202).send({ paradeId });
  });
}
