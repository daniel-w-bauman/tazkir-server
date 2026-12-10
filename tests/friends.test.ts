import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

type Push = { type: 'liveactivity' | 'alert'; token: string; payload: any };
const h = vi.hoisted(() => {
  // Fixtures register many devices from one IP.
  process.env.DEVICE_REGISTRATION_LIMIT = '1000';
  return {
  db: undefined as any,
  pushes: [] as Push[],
  liveResult: undefined as undefined | { ok: false; status: number; reason: string; retryable: boolean },
  };
});

vi.mock('../src/db.js', async () => {
  const { createPglitePool } = await import('./support/pglitePool.js');
  const created = createPglitePool();
  h.db = created.db;
  return { pool: created.pool, closeDatabase: async () => {} };
});

vi.mock('../src/apns.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/apns.js')>();
  return {
    ...actual,
    sendLiveActivityPush: vi.fn(async (_env: string, token: string, payload: unknown) => {
      h.pushes.push({ type: 'liveactivity', token, payload });
      return h.liveResult ?? { ok: true, apnsId: 'apns-id' };
    }),
    sendAlertPush: vi.fn(async (_env: string, token: string, payload: unknown) => {
      h.pushes.push({ type: 'alert', token, payload });
      return { ok: true, apnsId: 'apns-id' };
    }),
  };
});

const { buildServer } = await import('../src/app.js');
const { migrate } = await import('./support/pglitePool.js');

let app: FastifyInstance;
let tokenCounter = 0;
const hexToken = () => (++tokenCounter).toString(16).padStart(64, '0');

type Device = { id: string; secret: string; auth: { authorization: string }; pushToStart?: string; apnsToken?: string };

async function registerDevice(timeZone = 'UTC'): Promise<Device> {
  const response = await app.inject({ method: 'POST', url: '/v1/devices',
    payload: { timeZone, apnsEnvironment: 'sandbox', appVersion: '1.0' } });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return { id: body.deviceId, secret: body.deviceSecret, auth: { authorization: `Bearer ${body.deviceSecret}` } };
}

/** A device running the new app: tokens reported and a username claimed. */
async function newAppUser(username: string, timeZone = 'UTC', { pushToStart = true } = {}) {
  const device = await registerDevice(timeZone);
  if (pushToStart) {
    device.pushToStart = hexToken();
    await app.inject({ method: 'PUT', url: `/v1/devices/${device.id}/push-to-start-token`, headers: device.auth, payload: { token: device.pushToStart } });
  }
  device.apnsToken = hexToken();
  expect((await app.inject({ method: 'PUT', url: `/v1/devices/${device.id}/apns-token`, headers: device.auth,
    payload: { token: device.apnsToken } })).statusCode).toBe(204);
  const claimed = await app.inject({ method: 'PUT', url: '/v1/me/username', headers: device.auth, payload: { username } });
  expect(claimed.statusCode).toBe(200);
  return { ...device, userId: claimed.json().userId as string, username };
}

async function befriend(a: Awaited<ReturnType<typeof newAppUser>>, b: Awaited<ReturnType<typeof newAppUser>>) {
  const sent = await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: b.username } });
  expect(sent.statusCode).toBe(201);
  const accepted = await app.inject({ method: 'POST', url: `/v1/friend-requests/${sent.json().requestId}/accept`, headers: b.auth });
  expect(accepted.statusCode).toBe(204);
}

const friends = async (device: Device) => (await app.inject({ method: 'GET', url: '/v1/friends', headers: device.auth })).json();

const reminderPayload = (overrides: Record<string, unknown> = {}) => ({
  title: 'Take pills', localDateTime: '2030-01-01T08:00', timeZone: 'UTC', recurrence: { type: 'daily' }, isActive: true,
  liveActivity: { bundledID: 'parade', style: 'parade', emoji: ['💊'], leadMinutes: 0 }, ...overrides,
});

beforeAll(async () => {
  await migrate(h.db);
  app = await buildServer();
});
afterAll(async () => { await app.close(); await h.db.close(); });
beforeEach(() => { h.pushes.length = 0; h.liveResult = undefined; });

describe('backward compatibility (older apps)', () => {
  it('keeps the original device and reminder flow unchanged', async () => {
    const device = await registerDevice();
    const token = hexToken();
    expect((await app.inject({ method: 'PUT', url: `/v1/devices/${device.id}/push-to-start-token`, headers: device.auth, payload: { token } })).statusCode).toBe(204);
    const id = crypto.randomUUID();
    expect((await app.inject({ method: 'PUT', url: `/v1/reminders/${id}`, headers: device.auth, payload: reminderPayload() })).statusCode).toBe(204);
    const row = await h.db.query('SELECT sender_user_id,sender_username,received_at FROM reminders WHERE id=$1', [id]);
    expect(row.rows[0]).toEqual({ sender_user_id: null, sender_username: null, received_at: null });
    const occurrences = await h.db.query("SELECT state FROM occurrences WHERE reminder_id=$1", [id]);
    expect(occurrences.rows).toEqual([{ state: 'scheduled' }]);
    expect((await app.inject({ method: 'DELETE', url: `/v1/reminders/${id}`, headers: device.auth })).statusCode).toBe(204);
    expect(h.pushes).toHaveLength(0);
  });

  it('a device without a username is invisible to friends features', async () => {
    const device = await registerDevice();
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: device.auth })).json()).toEqual({ userId: null, username: null });
    const list = await app.inject({ method: 'GET', url: '/v1/friends', headers: device.auth });
    expect(list.statusCode).toBe(403);
    expect(list.json().error).toBe('username_required');
  });
});

describe('usernames', () => {
  it('claims, normalizes, rejects duplicates and invalid names, and renames', async () => {
    const a = await registerDevice();
    const b = await registerDevice();
    const claim = (device: Device, username: string) =>
      app.inject({ method: 'PUT', url: '/v1/me/username', headers: device.auth, payload: { username } });
    expect((await claim(a, '@Dan_1 ')).json().username).toBe('dan_1');
    expect((await claim(b, 'DAN_1')).statusCode).toBe(409);
    expect((await claim(b, 'x')).statusCode).toBe(400);
    expect((await claim(b, 'admin')).statusCode).toBe(400);
    expect((await claim(b, 'has space')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/v1/usernames/Dan_1', headers: b.auth })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/usernames/nobody_here', headers: b.auth })).statusCode).toBe(404);
    const renamed = await claim(a, 'daniel_1');
    expect(renamed.statusCode).toBe(200);
    expect((await claim(b, 'dan_1')).statusCode).toBe(200);
  });
});

describe('friend requests', () => {
  it('request → accept, with alert pushes, and friendships survive a rename', async () => {
    const a = await newAppUser('alice');
    const b = await newAppUser('bob', 'Asia/Jerusalem');
    const sent = await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: '@BOB' } });
    expect(sent.json()).toMatchObject({ status: 'pending' });
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]).toMatchObject({ type: 'alert', token: b.apnsToken,
      payload: { aps: { alert: { title: '@alice wants to be friends' }, 'content-available': 1 }, tazkir: { kind: 'friendRequest' } } });

    expect((await friends(a)).outgoing).toMatchObject([{ username: 'bob' }]);
    expect((await friends(b)).incoming).toMatchObject([{ username: 'alice', requestId: sent.json().requestId }]);
    expect((await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'bob' } })).statusCode).toBe(409);

    // Only the addressee can accept.
    expect((await app.inject({ method: 'POST', url: `/v1/friend-requests/${sent.json().requestId}/accept`, headers: a.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/friend-requests/${sent.json().requestId}/accept`, headers: b.auth })).statusCode).toBe(204);
    expect(h.pushes.at(-1)).toMatchObject({ type: 'alert', token: a.apnsToken, payload: { tazkir: { kind: 'friendAccepted' } } });

    expect((await friends(a)).friends).toMatchObject([{ username: 'bob', userId: b.userId, timeZone: 'Asia/Jerusalem' }]);
    await app.inject({ method: 'PUT', url: '/v1/me/username', headers: b.auth, payload: { username: 'robert' } });
    expect((await friends(a)).friends).toMatchObject([{ username: 'robert', userId: b.userId }]);
    expect((await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: b.auth, payload: { username: 'alice' } })).statusCode).toBe(409);
  });

  it('a mutual request auto-accepts; decline, cancel and unfriend delete the row', async () => {
    const a = await newAppUser('carol');
    const b = await newAppUser('dave');
    await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'dave' } });
    const back = await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: b.auth, payload: { username: 'carol' } });
    expect(back.json().status).toBe('accepted');
    expect((await friends(a)).friends).toHaveLength(1);

    expect((await app.inject({ method: 'DELETE', url: `/v1/friends/${b.userId}`, headers: a.auth })).statusCode).toBe(204);
    expect((await friends(b)).friends).toHaveLength(0);

    const again = await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'dave' } });
    expect((await app.inject({ method: 'DELETE', url: `/v1/friend-requests/${again.json().requestId}`, headers: b.auth })).statusCode).toBe(204);
    const third = await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'dave' } });
    expect(third.statusCode).toBe(201);
    expect((await app.inject({ method: 'DELETE', url: `/v1/friend-requests/${third.json().requestId}`, headers: a.auth })).statusCode).toBe(204);
    expect((await friends(a)).outgoing).toHaveLength(0);

    expect((await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'carol' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/v1/friend-requests', headers: a.auth, payload: { username: 'ghost_user' } })).statusCode).toBe(404);
  });
});

describe('reminders sent to a friend', () => {
  it('lands on the recipient device in their time zone; only the recipient controls it', async () => {
    const sender = await newAppUser('erin', 'America/New_York');
    const recipient = await newAppUser('frank', 'UTC');
    const stranger = await newAppUser('gina');
    // The recipient moved: the app reports its new zone.
    expect((await app.inject({ method: 'PUT', url: `/v1/devices/${recipient.id}/time-zone`, headers: recipient.auth,
      payload: { timeZone: 'Asia/Jerusalem' } })).statusCode).toBe(204);

    const send = (from: typeof sender, to: string, body: Record<string, unknown> = {}) => app.inject({
      method: 'POST', url: `/v1/friends/${to}/reminders`, headers: from.auth,
      payload: { title: 'Call mom', localDateTime: '2030-01-01T08:00', recurrence: { type: 'none' }, emoji: ['📞'], ...body },
    });
    expect((await send(sender, recipient.userId)).statusCode).toBe(403);
    await befriend(sender, recipient);
    h.pushes.length = 0;

    expect((await send(sender, recipient.userId, { localDateTime: '2001-01-01T08:00' })).json().error).toBe('time_in_past');
    const sent = await send(sender, recipient.userId);
    expect(sent.statusCode).toBe(201);
    const { reminderId } = sent.json();

    const row = await h.db.query('SELECT device_id,time_zone,sender_username FROM reminders WHERE id=$1', [reminderId]);
    expect(row.rows[0]).toEqual({ device_id: recipient.id, time_zone: 'Asia/Jerusalem', sender_username: 'erin' });
    const occurrence = await h.db.query('SELECT due_at FROM occurrences WHERE reminder_id=$1', [reminderId]);
    expect(occurrence.rows[0].due_at.toISOString()).toBe('2030-01-01T06:00:00.000Z'); // 08:00 in Jerusalem
    expect(h.pushes).toMatchObject([{ type: 'alert', token: recipient.apnsToken, payload: {
      aps: { alert: { title: '@erin sent you a reminder', body: 'Call mom · Jan 1 at 8:00 AM' } },
      tazkir: { kind: 'reminderReceived', reminderId } } }]);

    const inbox = await app.inject({ method: 'GET', url: '/v1/inbox/reminders', headers: recipient.auth });
    expect(inbox.json().reminders).toEqual([expect.objectContaining({
      id: reminderId, title: 'Call mom', localDateTime: '2030-01-01T08:00', timeZone: 'Asia/Jerusalem',
      recurrence: { type: 'none' }, emoji: ['📞'], senderUsername: 'erin' })]);
    expect((await app.inject({ method: 'GET', url: '/v1/inbox/reminders', headers: sender.auth })).json().reminders).toEqual([]);
    expect((await app.inject({ method: 'POST', url: '/v1/inbox/reminders/ack', headers: recipient.auth, payload: { ids: [reminderId] } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/v1/inbox/reminders', headers: recipient.auth })).json().reminders).toEqual([]);

    // The sender (or anyone else) can't touch it.
    const put = (device: Device, body = reminderPayload({ title: 'Hacked' })) =>
      app.inject({ method: 'PUT', url: `/v1/reminders/${reminderId}`, headers: device.auth, payload: body });
    expect((await put(sender)).statusCode).toBe(404);
    expect((await put(stranger)).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/reminders/${reminderId}`, headers: sender.auth })).statusCode).toBe(404);

    // The recipient's app resyncs it unchanged: occurrence and sender kept.
    const resync = reminderPayload({ title: 'Call mom', localDateTime: '2030-01-01T08:00', timeZone: 'Asia/Jerusalem',
      recurrence: { type: 'none' }, liveActivity: { bundledID: 'parade', style: 'parade', emoji: ['📞'], leadMinutes: 0 } });
    expect((await put(recipient, resync)).statusCode).toBe(204);
    const after = await h.db.query("SELECT r.sender_username,o.state FROM reminders r JOIN occurrences o ON o.reminder_id=r.id WHERE r.id=$1", [reminderId]);
    expect(after.rows).toEqual([{ sender_username: 'erin', state: 'scheduled' }]);
    // ...and can edit or delete it like its own.
    expect((await put(recipient, { ...resync, title: 'Call mom 📞' })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `/v1/reminders/${reminderId}`, headers: recipient.auth })).statusCode).toBe(204);

    // Unfriending leaves reminders already sent in place.
    const second = (await send(sender, recipient.userId)).json().reminderId;
    await app.inject({ method: 'DELETE', url: `/v1/friends/${recipient.userId}`, headers: sender.auth });
    expect((await h.db.query('SELECT 1 FROM reminders WHERE id=$1', [second])).rows).toHaveLength(1);
  });
});

describe('parades', () => {
  it('starts a Live Activity on the friend’s phone, rate-limited per pair', async () => {
    const a = await newAppUser('hana');
    const b = await newAppUser('ivan');
    const parade = (emoji: unknown) => app.inject({ method: 'POST', url: `/v1/friends/${b.userId}/parades`, headers: a.auth, payload: { emoji } });
    expect((await parade(['🎉'])).statusCode).toBe(403);
    await befriend(a, b);
    h.pushes.length = 0;

    expect((await parade(['abc'])).statusCode).toBe(400);
    expect((await parade([])).statusCode).toBe(400);
    const sent = await parade(['🎉', '🎊', '🇮🇱']);
    expect(sent.statusCode).toBe(202);
    expect(h.pushes).toHaveLength(1);
    const { payload } = h.pushes[0];
    expect(h.pushes[0].token).toBe(b.pushToStart);
    expect(payload.aps.event).toBe('start');
    expect(payload.aps.attributes).toEqual({ reminderID: `parade:${sent.json().paradeId}`, title: '@hana', emoji: ['🎉', '🎊', '🇮🇱'], sender: 'hana' });
    expect(payload.aps['stale-date']).toBeUndefined();
    expect(payload.aps['content-state'].fireDate).toBe(payload.aps['content-state'].startDate);

    const tooSoon = await parade(['🎉']);
    expect(tooSoon.statusCode).toBe(429);
    expect(tooSoon.json().retryAfter).toBeGreaterThan(0);
    const delivered = await h.db.query('SELECT delivery FROM parades WHERE id=$1', [sent.json().paradeId]);
    expect(delivered.rows[0].delivery).toBe('liveactivity');
  });

  it('falls back to an alert push without a push-to-start token or when it fails', async () => {
    const a = await newAppUser('jack');
    const b = await newAppUser('kate', 'UTC', { pushToStart: false });
    const c = await newAppUser('liam');
    await befriend(a, b);
    await befriend(a, c);
    h.pushes.length = 0;
    expect((await app.inject({ method: 'POST', url: `/v1/friends/${b.userId}/parades`, headers: a.auth, payload: { emoji: ['🐶'] } })).statusCode).toBe(202);
    expect(h.pushes).toMatchObject([{ type: 'alert', token: b.apnsToken,
      payload: { aps: { alert: { title: '@jack' } }, tazkir: { kind: 'parade', emoji: ['🐶'], sender: 'jack' } } }]);

    h.pushes.length = 0;
    h.liveResult = { ok: false, status: 410, reason: 'Unregistered', retryable: false };
    expect((await app.inject({ method: 'POST', url: `/v1/friends/${c.userId}/parades`, headers: a.auth, payload: { emoji: ['🐶'] } })).statusCode).toBe(202);
    expect(h.pushes.map((push) => push.type)).toEqual(['liveactivity', 'alert']);
    const device = await h.db.query('SELECT push_to_start_token FROM devices WHERE id=$1', [c.id]);
    expect(device.rows[0].push_to_start_token).toBeNull();
  });
});
