import Fastify, { type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from './db.js';
import { config } from './config.js';
import { createDeviceSecret, hashSecret } from './security.js';
import { effectiveLeadMinutes, nextOccurrence, validateTimeZone, type ReminderSchedule } from './scheduling.js';
import { endPayload } from './payloads.js';
import { sendLiveActivityPush, type ApnsEnvironment } from './apns.js';

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

const uuid = z.string().uuid();
const registrationSchema = z.object({
  timeZone: z.string().min(1).max(100),
  apnsEnvironment: z.enum(['sandbox', 'production']),
  appVersion: z.string().min(1).max(64),
});
const reminderSchema = z.object({
  title: z.string().trim().min(1).max(256),
  localDateTime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  timeZone: z.string().min(1).max(100),
  recurrence: z.discriminatedUnion('type', [
    z.object({ type: z.literal('none') }),
    z.object({ type: z.literal('daily') }),
    z.object({ type: z.literal('weekly') }),
    z.object({ type: z.literal('everyNDays'), n: z.number().int().min(1).max(365) }),
  ]),
  isActive: z.boolean(),
  liveActivity: z.object({
    bundledID: z.string().min(1).max(100),
    style: z.string().min(1).max(40),
    emoji: z.array(z.string().min(1).max(16)).max(8),
    leadMinutes: z.number().int().min(0).max(480).default(0),
  }),
});
const pushTokenSchema = z.object({ token: z.string().regex(/^(?:[a-fA-F0-9]{32,512})$/) });
const activitySchema = z.object({
  reminderId: uuid,
  occurrenceAt: z.string().datetime({ offset: true }),
  activityId: z.string().min(1).max(256),
  updateToken: z.string().regex(/^(?:[a-fA-F0-9]{32,512})$/),
});

type AuthenticatedRequest = FastifyRequest & { deviceId?: string };
type DeviceRow = { id: string; apns_environment: ApnsEnvironment; push_to_start_token: string | null };
type ActivityOccurrence = {
  id: string; state: string; due_at: Date; start_at: Date; end_at: Date;
  activity_id: string | null; update_token: string | null; last_timestamp: string; end_reason?: string | null;
  prior_update_token?: string | null;
};

function validateTimezone(timeZone: string): void {
  if (!validateTimeZone(timeZone)) throw new HttpError(400, 'timeZone must be a valid IANA time zone');
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues.map((item) => item.message).join('; '));
  return result.data;
}

async function authenticate(request: AuthenticatedRequest): Promise<void> {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '');
  if (!match) throw new HttpError(401, 'Bearer device secret required');
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM devices WHERE secret_hash=$1 AND disabled_at IS NULL', [hashSecret(match[1])],
  );
  if (!result.rows[0]) throw new HttpError(401, 'Invalid device credentials');
  request.deviceId = result.rows[0].id;
}

async function requireDevice(request: AuthenticatedRequest): Promise<string> {
  if (!request.deviceId) await authenticate(request);
  return request.deviceId!;
}

async function recordPush(occurrenceId: string, kind: 'start' | 'due' | 'end', result: Awaited<ReturnType<typeof sendLiveActivityPush>>): Promise<void> {
  console.log(JSON.stringify({ msg: 'push', occurrence: occurrenceId, kind, status: result.ok ? 'sent' : 'failed',
    apnsStatus: result.ok ? 200 : result.status, reason: result.ok ? undefined : result.reason }));
  await pool.query(
    'INSERT INTO push_log (occurrence_id, kind, apns_id, status, reason) VALUES ($1,$2,$3,$4,$5)',
    [occurrenceId, kind, result.ok ? result.apnsId : null, result.ok ? 'sent' : 'failed', result.ok ? null : result.reason.slice(0, 128)],
  );
}

async function sendEnd(device: DeviceRow, occurrence: ActivityOccurrence, reason = 'done'): Promise<void> {
  if (!occurrence.update_token) return;
  const now = Math.max(Math.floor(Date.now() / 1000), Number(occurrence.last_timestamp) + 1);
  const payload = endPayload(now, occurrence.due_at, occurrence.start_at, reason);
  const result = await sendLiveActivityPush(device.apns_environment, occurrence.update_token, payload, now + 60);
  await recordPush(occurrence.id, 'end', result);
}

export async function buildServer() {
  const app = Fastify({ logger: true, trustProxy: true, bodyLimit: 64 * 1024 });
  await app.register(rateLimit, {
    global: false,
    max: config.DEVICE_REGISTRATION_LIMIT,
    timeWindow: '1 minute',
  });

  app.setErrorHandler((error, _request, reply) => {
    const candidateStatus = error instanceof HttpError
      ? error.statusCode
      : typeof error === 'object' && error !== null && 'statusCode' in error && typeof error.statusCode === 'number'
        ? error.statusCode : 500;
    const status = candidateStatus >= 400 && candidateStatus < 500 ? candidateStatus : 500;
    if (status >= 500) app.log.error({ err: error }, 'Request failed');
    reply.code(status).send({ error: status >= 500 ? 'Internal server error' : error instanceof Error ? error.message : 'Invalid request' });
  });

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'Not found' }));

  app.get('/healthz', async (_request, reply) => {
    try { await pool.query('SELECT 1'); return reply.code(200).send({ status: 'ok' }); }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });

  app.post('/v1/devices', { config: { rateLimit: { max: config.DEVICE_REGISTRATION_LIMIT, timeWindow: '1 hour' } } }, async (request, reply) => {
    const body = parse(registrationSchema, request.body);
    validateTimezone(body.timeZone);
    const id = randomUUID();
    const deviceSecret = createDeviceSecret();
    await pool.query(
      `INSERT INTO devices (id, secret_hash, time_zone, apns_environment, app_version)
       VALUES ($1,$2,$3,$4,$5)`,
      [id, hashSecret(deviceSecret), body.timeZone, body.apnsEnvironment, body.appVersion],
    );
    return reply.code(201).send({ deviceId: id, deviceSecret });
  });

  app.put('/v1/devices/:deviceId/push-to-start-token', { preHandler: authenticate }, async (request, reply) => {
    const { deviceId } = parse(z.object({ deviceId: uuid }), request.params);
    const device = await requireDevice(request as AuthenticatedRequest);
    if (device !== deviceId) throw new HttpError(403, 'Device does not match credentials');
    const { token } = parse(pushTokenSchema, request.body);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const prior = await client.query<{ push_to_start_token: string | null }>(
        'SELECT push_to_start_token FROM devices WHERE id=$1 FOR UPDATE', [deviceId],
      );
      await client.query('UPDATE devices SET push_to_start_token=$1, token_updated_at=now() WHERE id=$2', [token.toLowerCase(), deviceId]);
      if (!prior.rows[0]?.push_to_start_token) {
        await client.query(
          `UPDATE occurrences SET claimed_action=NULL,claim_until=NULL
           WHERE state='scheduled' AND claimed_action='start' AND reminder_id IN
             (SELECT id FROM reminders WHERE device_id=$1)`, [deviceId],
        );
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    return reply.code(204).send();
  });

  app.put('/v1/reminders/:reminderId', { preHandler: authenticate }, async (request, reply) => {
    const { reminderId } = parse(z.object({ reminderId: uuid }), request.params);
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const body = parse(reminderSchema, request.body);
    validateTimezone(body.timeZone);
    let dueAt: Date | null = null;
    try { dueAt = nextOccurrence(body as ReminderSchedule, new Date(Date.now() - 1)); }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid schedule'); }

    const client = await pool.connect();
    const endings: ActivityOccurrence[] = [];
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [reminderId]);
      const existing = await client.query<{
        device_id: string; local_date_time: string; time_zone: string; recurrence_type: string;
        recurrence_n: number | null; is_active: boolean; lead_minutes: number; deleted_at: Date | null;
      }>(
        `SELECT device_id,to_char(local_date_time,'YYYY-MM-DD"T"HH24:MI') AS local_date_time,time_zone,
           recurrence_type,recurrence_n,is_active,lead_minutes,deleted_at
         FROM reminders WHERE id=$1 FOR UPDATE`, [reminderId],
      );
      const current = existing.rows[0];
      if (current && current.device_id !== deviceId) throw new HttpError(404, 'Reminder not found');
      // The app re-PUTs every reminder on each launch, including the
      // background launch iOS does right after a push-to-start (to hand the
      // app the new activity's update token). Cancelling occurrences on that
      // no-op resync ended the just-started Live Activity within seconds, so
      // only reset occurrences when the schedule actually changed.
      const requestedN = body.recurrence.type === 'everyNDays' ? body.recurrence.n : null;
      const scheduleUnchanged = !!current && current.deleted_at === null
        && current.local_date_time === body.localDateTime && current.time_zone === body.timeZone
        && current.recurrence_type === body.recurrence.type && (current.recurrence_n ?? null) === requestedN
        && current.is_active === body.isActive && current.lead_minutes === (body.liveActivity.leadMinutes ?? 0);
      if (!scheduleUnchanged) {
        const prior = await client.query<ActivityOccurrence>(
          `SELECT o.* FROM occurrences o JOIN reminders r ON r.id=o.reminder_id
           WHERE r.id=$1 AND r.device_id=$2 AND o.state IN ('started','alerted') FOR UPDATE OF o`,
          [reminderId, deviceId],
        );
        endings.push(...prior.rows);
        await client.query(
          `UPDATE occurrences SET state='ended', end_reason='cancelled', claimed_action=NULL, claim_until=NULL
           WHERE reminder_id=$1 AND state <> 'ended'`, [reminderId],
        );
      }
      await client.query(
        `INSERT INTO reminders (id,device_id,title,local_date_time,time_zone,recurrence_type,recurrence_n,is_active,
           bundled_id,style,emoji,lead_minutes,updated_at,deleted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now(),NULL)
            ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,local_date_time=EXCLUDED.local_date_time,
           time_zone=EXCLUDED.time_zone,recurrence_type=EXCLUDED.recurrence_type,recurrence_n=EXCLUDED.recurrence_n,
           is_active=EXCLUDED.is_active,bundled_id=EXCLUDED.bundled_id,style=EXCLUDED.style,emoji=EXCLUDED.emoji,
           lead_minutes=EXCLUDED.lead_minutes,updated_at=now(),deleted_at=NULL
         WHERE reminders.device_id=EXCLUDED.device_id`,
        [reminderId, deviceId, body.title, body.localDateTime, body.timeZone, body.recurrence.type,
          body.recurrence.type === 'everyNDays' ? body.recurrence.n : null, body.isActive,
          body.liveActivity.bundledID, body.liveActivity.style, JSON.stringify(body.liveActivity.emoji), body.liveActivity.leadMinutes ?? 0],
      );
      const owner = await client.query('SELECT device_id FROM reminders WHERE id=$1', [reminderId]);
      if (owner.rowCount === 0 || owner.rows[0].device_id !== deviceId) throw new HttpError(404, 'Reminder not found');
      // With an unchanged schedule, keep what's in flight: don't add an
      // occurrence if one is still live, or if this due time was already
      // handled (e.g. marked done).
      const keepExisting = scheduleUnchanged && dueAt !== null && ((await client.query(
        `SELECT 1 FROM occurrences WHERE reminder_id=$1 AND (state <> 'ended' OR due_at=$2) LIMIT 1`,
        [reminderId, dueAt],
      )).rowCount ?? 0) > 0;
      if (dueAt && body.isActive && !keepExisting) {
        const leadMs = effectiveLeadMinutes(body.liveActivity.leadMinutes ?? 0, config.GRACE_PERIOD_MINUTES) * 60_000;
        await client.query(
          `INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state)
           VALUES ($1,$2,$3,$4,$5,'scheduled')
           ON CONFLICT (reminder_id,due_at) WHERE state <> 'ended' DO NOTHING`,
          [randomUUID(), reminderId, dueAt, new Date(dueAt.getTime() - leadMs), new Date(dueAt.getTime() + config.GRACE_PERIOD_MINUTES * 60_000)],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    const deviceResult = await pool.query<DeviceRow>('SELECT id,apns_environment,push_to_start_token FROM devices WHERE id=$1', [deviceId]);
    for (const occurrence of endings) await sendEnd(deviceResult.rows[0], occurrence, 'cancelled');
    return reply.code(204).send();
  });

  app.delete('/v1/reminders/:reminderId', { preHandler: authenticate }, async (request, reply) => {
    const { reminderId } = parse(z.object({ reminderId: uuid }), request.params);
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const client = await pool.connect();
    let endings: ActivityOccurrence[] = [];
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT id FROM reminders WHERE id=$1 AND device_id=$2 FOR UPDATE', [reminderId, deviceId]);
      if (found.rowCount === 0) throw new HttpError(404, 'Reminder not found');
      const prior = await client.query<ActivityOccurrence>(
        "SELECT * FROM occurrences WHERE reminder_id=$1 AND state IN ('started','alerted') FOR UPDATE", [reminderId],
      );
      endings = prior.rows;
      await client.query("UPDATE occurrences SET state='ended',end_reason='cancelled',claimed_action=NULL,claim_until=NULL WHERE reminder_id=$1 AND state <> 'ended'", [reminderId]);
      await client.query('UPDATE reminders SET is_active=false,deleted_at=now(),updated_at=now() WHERE id=$1', [reminderId]);
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    const deviceResult = await pool.query<DeviceRow>('SELECT id,apns_environment,push_to_start_token FROM devices WHERE id=$1', [deviceId]);
    for (const occurrence of endings) await sendEnd(deviceResult.rows[0], occurrence, 'cancelled');
    await pool.query('DELETE FROM reminders WHERE id=$1 AND device_id=$2', [reminderId, deviceId]);
    return reply.code(204).send();
  });

  app.post('/v1/activities', { preHandler: authenticate }, async (request, reply) => {
    const body = parse(activitySchema, request.body);
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const dueAt = new Date(body.occurrenceAt);
    const updateToken = body.updateToken.toLowerCase();
    const result = await pool.query<ActivityOccurrence>(
      `WITH target AS (
         SELECT o.id,o.update_token AS prior_update_token
         FROM occurrences o JOIN reminders r ON r.id=o.reminder_id
         WHERE r.id=$3 AND r.device_id=$4 AND o.due_at=$5 FOR UPDATE OF o
       )
       UPDATE occurrences o SET activity_id=$1,update_token=$2
       FROM target t WHERE o.id=t.id
       RETURNING o.*,t.prior_update_token`,
      [body.activityId, updateToken, body.reminderId, deviceId, dueAt],
    );
    if (result.rowCount === 0) throw new HttpError(404, 'Occurrence not found');
    const occurrence = result.rows[0];
    if (!occurrence.prior_update_token && occurrence.state === 'started' && occurrence.due_at.getTime() <= Date.now()) {
      await pool.query(
        "UPDATE occurrences SET claimed_action=NULL,claim_until=NULL WHERE id=$1 AND state='started' AND claimed_action='due'",
        [occurrence.id],
      );
    }
    if (occurrence.state === 'ended' && !occurrence.prior_update_token) {
      const device = await pool.query<DeviceRow>('SELECT id,apns_environment,push_to_start_token FROM devices WHERE id=$1', [deviceId]);
      await sendEnd(device.rows[0], occurrence, occurrence.end_reason ?? 'done');
    }
    return reply.code(204).send();
  });

  app.post('/v1/reminders/:reminderId/occurrences/:occurrenceAt/done', { preHandler: authenticate }, async (request, reply) => {
    const params = parse(z.object({ reminderId: uuid, occurrenceAt: z.string().datetime({ offset: true }) }), request.params);
    const deviceId = await requireDevice(request as AuthenticatedRequest);
    const client = await pool.connect();
    let occurrence: ActivityOccurrence | undefined;
    let device: DeviceRow | undefined;
    let reminder: { id: string; local_date_time: string; time_zone: string; recurrence_type: 'none'|'daily'|'weekly'|'everyNDays'; recurrence_n: number | null; is_active: boolean; lead_minutes: number; } | undefined;
    try {
      await client.query('BEGIN');
      const found = await client.query<ActivityOccurrence & { device_id: string }>(
        `SELECT o.*,r.device_id FROM occurrences o JOIN reminders r ON r.id=o.reminder_id
         WHERE r.id=$1 AND r.device_id=$2 AND o.due_at=$3 FOR UPDATE OF o`,
        [params.reminderId, deviceId, new Date(params.occurrenceAt)],
      );
      if (found.rowCount === 0) throw new HttpError(404, 'Occurrence not found');
      occurrence = found.rows[0];
      if (occurrence.state !== 'ended') {
        await client.query("UPDATE occurrences SET state='ended',end_reason='done',claimed_action=NULL,claim_until=NULL WHERE id=$1", [occurrence.id]);
        const reminderResult = await client.query(
          `SELECT id,to_char(local_date_time,'YYYY-MM-DD"T"HH24:MI') AS local_date_time,
             time_zone,recurrence_type,recurrence_n,is_active,lead_minutes FROM reminders WHERE id=$1`, [params.reminderId],
        );
        reminder = reminderResult.rows[0];
        const deviceResult = await client.query<DeviceRow>('SELECT id,apns_environment,push_to_start_token FROM devices WHERE id=$1', [deviceId]);
        device = deviceResult.rows[0];
        if (reminder?.is_active) {
          const recurrence = reminder.recurrence_type === 'everyNDays'
            ? { type: 'everyNDays' as const, n: reminder.recurrence_n! }
            : { type: reminder.recurrence_type as 'none'|'daily'|'weekly' };
          const schedule = { localDateTime: reminder.local_date_time, timeZone: reminder.time_zone, recurrence };
          const dueAt = nextOccurrence(schedule, new Date(Math.max(Date.now(), occurrence.due_at.getTime())));
          if (dueAt) await client.query(
            `INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state) VALUES ($1,$2,$3,$4,$5,'scheduled')
             ON CONFLICT (reminder_id,due_at) WHERE state <> 'ended' DO NOTHING`,
             [randomUUID(), params.reminderId, dueAt, new Date(dueAt.getTime() - effectiveLeadMinutes(reminder.lead_minutes, config.GRACE_PERIOD_MINUTES) * 60_000), new Date(dueAt.getTime() + config.GRACE_PERIOD_MINUTES * 60_000)],
          );
        }
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    if (occurrence && device && occurrence.state !== 'ended') await sendEnd(device, occurrence, 'done');
    return reply.code(204).send();
  });

  return app;
}
