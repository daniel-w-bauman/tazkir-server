import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from './db.js';
import { config } from './config.js';
import { createDeviceSecret, hashSecret } from './security.js';
import { HttpError, authenticate, parse, requireDevice, uuid, validateTimezone, type AuthenticatedRequest } from './http.js';
import { registerFriendRoutes } from './friends.js';
import { reminderSchema, sendEnd, upsertReminder, type ActivityOccurrence, type DeviceRow } from './reminders.js';
import { effectiveLeadMinutes, nextOccurrence } from './scheduling.js';

const registrationSchema = z.object({
  timeZone: z.string().min(1).max(100),
  apnsEnvironment: z.enum(['sandbox', 'production']),
  appVersion: z.string().min(1).max(64),
});
const pushTokenSchema = z.object({ token: z.string().regex(/^(?:[a-fA-F0-9]{32,512})$/) });
const activitySchema = z.object({
  reminderId: uuid,
  occurrenceAt: z.string().datetime({ offset: true }),
  activityId: z.string().min(1).max(256),
  updateToken: z.string().regex(/^(?:[a-fA-F0-9]{32,512})$/),
});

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
    await upsertReminder(deviceId, reminderId, body);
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

  registerFriendRoutes(app);

  return app;
}
