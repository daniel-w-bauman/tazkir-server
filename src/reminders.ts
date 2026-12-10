import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from './db.js';
import { config } from './config.js';
import { HttpError, validateTimezone } from './http.js';
import { effectiveLeadMinutes, nextOccurrence, type ReminderSchedule } from './scheduling.js';
import { endPayload } from './payloads.js';
import { sendLiveActivityPush, type ApnsEnvironment } from './apns.js';

export const reminderSchema = z.object({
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
export type DeviceRow = { id: string; apns_environment: ApnsEnvironment; push_to_start_token: string | null };
export type ActivityOccurrence = {
  id: string; state: string; due_at: Date; start_at: Date; end_at: Date;
  activity_id: string | null; update_token: string | null; last_timestamp: string; end_reason?: string | null;
  prior_update_token?: string | null;
};

async function recordPush(occurrenceId: string, kind: 'start' | 'due' | 'end', result: Awaited<ReturnType<typeof sendLiveActivityPush>>): Promise<void> {
  console.log(JSON.stringify({ msg: 'push', occurrence: occurrenceId, kind, status: result.ok ? 'sent' : 'failed',
    apnsStatus: result.ok ? 200 : result.status, reason: result.ok ? undefined : result.reason }));
  await pool.query(
    'INSERT INTO push_log (occurrence_id, kind, apns_id, status, reason) VALUES ($1,$2,$3,$4,$5)',
    [occurrenceId, kind, result.ok ? result.apnsId : null, result.ok ? 'sent' : 'failed', result.ok ? null : result.reason.slice(0, 128)],
  );
}

export async function sendEnd(device: DeviceRow, occurrence: ActivityOccurrence, reason = 'done'): Promise<void> {
  if (!occurrence.update_token) return;
  const now = Math.max(Math.floor(Date.now() / 1000), Number(occurrence.last_timestamp) + 1);
  const payload = endPayload(now, occurrence.due_at, occurrence.start_at, reason);
  const result = await sendLiveActivityPush(device.apns_environment, occurrence.update_token, payload, now + 60);
  await recordPush(occurrence.id, 'end', result);
}

export type ReminderBody = z.infer<typeof reminderSchema>;

/**
 * Creates or updates a reminder owned by `deviceId` and (re)schedules its next
 * occurrence. `PUT /v1/reminders/:id` and sending a reminder to a friend
 * (which creates it on the friend's device) share this one code path.
 */
export async function upsertReminder(
  deviceId: string,
  reminderId: string,
  body: ReminderBody,
  sender?: { userId: string; username: string },
): Promise<void> {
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
    // sender_* are only written on insert (a friend's reminder); the owner's
    // later PUTs never change them.
    await client.query(
      `INSERT INTO reminders (id,device_id,title,local_date_time,time_zone,recurrence_type,recurrence_n,is_active,
         bundled_id,style,emoji,lead_minutes,updated_at,deleted_at,sender_user_id,sender_username)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,now(),NULL,$13,$14)
          ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title,local_date_time=EXCLUDED.local_date_time,
         time_zone=EXCLUDED.time_zone,recurrence_type=EXCLUDED.recurrence_type,recurrence_n=EXCLUDED.recurrence_n,
         is_active=EXCLUDED.is_active,bundled_id=EXCLUDED.bundled_id,style=EXCLUDED.style,emoji=EXCLUDED.emoji,
         lead_minutes=EXCLUDED.lead_minutes,updated_at=now(),deleted_at=NULL
       WHERE reminders.device_id=EXCLUDED.device_id`,
      [reminderId, deviceId, body.title, body.localDateTime, body.timeZone, body.recurrence.type,
        body.recurrence.type === 'everyNDays' ? body.recurrence.n : null, body.isActive,
        body.liveActivity.bundledID, body.liveActivity.style, JSON.stringify(body.liveActivity.emoji), body.liveActivity.leadMinutes ?? 0,
        sender?.userId ?? null, sender?.username ?? null],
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
}
