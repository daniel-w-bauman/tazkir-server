import { randomUUID } from 'node:crypto';
import { pool } from './db.js';
import { config } from './config.js';
import { sendLiveActivityPush, type ApnsEnvironment, type ApnsResult } from './apns.js';
import { duePayload, endPayload, startPayload } from './payloads.js';
import { effectiveLeadMinutes, nextOccurrence } from './scheduling.js';

type Claimed = {
  id: string; reminder_id: string; due_at: Date; start_at: Date; end_at: Date;
  state: 'scheduled'|'started'|'alerted'; claimed_action: 'start'|'due'|'end'|'missed';
  activity_id: string | null; update_token: string | null; last_timestamp: string;
  title: string; time_zone: string;
  bundled_id: string; style: string; emoji: string[]; sender_username: string | null;
  device_id: string; apns_environment: ApnsEnvironment; push_to_start_token: string | null;
};

function nextRetrySeconds(attempt: number): number {
  return Math.min(300, 5 * (2 ** Math.min(attempt - 1, 6)));
}

async function claimOne(now = new Date()): Promise<Claimed | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const selected = await client.query<Claimed>(
      `SELECT o.id,o.reminder_id,o.due_at,o.start_at,o.end_at,o.state,o.activity_id,o.update_token,o.last_timestamp,
          r.title,r.time_zone,r.bundled_id,r.style,r.emoji,r.sender_username,
          d.id AS device_id,d.apns_environment,d.push_to_start_token,
          CASE
            WHEN o.state='scheduled' AND o.due_at < ($1::timestamptz - ($2::int * interval '1 minute')) THEN 'missed'
            WHEN o.state='started' AND o.due_at < ($1::timestamptz - ($2::int * interval '1 minute')) THEN 'missed'
            WHEN o.state='scheduled' AND o.start_at <= $1::timestamptz THEN 'start'
            WHEN o.state='started' AND o.due_at <= $1::timestamptz THEN 'due'
            WHEN o.state IN ('started','alerted') AND o.end_at <= $1::timestamptz THEN 'end'
          END AS claimed_action
       FROM occurrences o JOIN reminders r ON r.id=o.reminder_id JOIN devices d ON d.id=r.device_id
       WHERE r.is_active=true AND r.deleted_at IS NULL AND o.state IN ('scheduled','started','alerted')
         AND (o.claim_until IS NULL OR o.claim_until < $1::timestamptz)
         AND ((o.state='scheduled' AND (o.start_at <= $1::timestamptz OR o.due_at < ($1::timestamptz - ($2::int * interval '1 minute'))))
           OR (o.state='started' AND o.due_at <= $1::timestamptz)
           OR (o.state IN ('started','alerted') AND o.end_at <= $1::timestamptz))
       ORDER BY COALESCE(o.start_at,o.due_at),o.created_at
       LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
      [now, config.GRACE_PERIOD_MINUTES],
    );
    const row = selected.rows[0];
    if (!row) { await client.query('COMMIT'); return null; }
    const lease = new Date(now.getTime() + 120_000);
    const reserved = await client.query<{ last_timestamp: string }>(
      'UPDATE occurrences SET claimed_action=$2,claim_until=$3,last_timestamp=GREATEST(last_timestamp+1,$4) WHERE id=$1 RETURNING last_timestamp',
      [row.id, row.claimed_action, lease, Math.floor(now.getTime() / 1000)],
    );
    row.last_timestamp = reserved.rows[0].last_timestamp;
    await client.query('COMMIT');
    return row;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function addPushLog(row: Claimed, kind: 'start'|'due'|'end', result: ApnsResult | null, status: string, reason?: string) {
  console.log(JSON.stringify({ msg: 'push', occurrence: row.id, reminder: row.reminder_id, kind, status,
    apnsStatus: result && !result.ok ? result.status : result ? 200 : null,
    reason: reason ?? (result && !result.ok ? result.reason : undefined) }));
  await pool.query(
    'INSERT INTO push_log (occurrence_id,kind,apns_id,status,reason,attempt) VALUES ($1,$2,$3,$4,$5,(SELECT count(*)+1 FROM push_log WHERE occurrence_id=$1 AND kind=$2))',
    [row.id, kind, result?.ok ? result.apnsId : null, status, (reason ?? (result && !result.ok ? result.reason : null))?.slice(0, 128) ?? null],
  );
}

async function createFollowingOccurrence(row: Claimed): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query<{
    local_date_time: string; time_zone: string; recurrence_type: 'none'|'daily'|'weekly'|'everyNDays';
    recurrence_n: number | null; lead_minutes: number; is_active: boolean;
    }>(`SELECT to_char(local_date_time,'YYYY-MM-DD"T"HH24:MI') AS local_date_time,time_zone,
        recurrence_type,recurrence_n,lead_minutes,is_active FROM reminders WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`, [row.reminder_id]);
    const reminder = current.rows[0];
    if (!reminder?.is_active || reminder.recurrence_type === 'none') { await client.query('COMMIT'); return; }
    const recurrence = reminder.recurrence_type === 'everyNDays'
      ? { type: 'everyNDays' as const, n: reminder.recurrence_n! }
      : { type: reminder.recurrence_type as 'daily'|'weekly' };
    const schedule = { localDateTime: reminder.local_date_time, timeZone: reminder.time_zone, recurrence };
    const next = nextOccurrence(schedule, new Date(Math.max(Date.now(), row.due_at.getTime())));
    if (!next) { await client.query('COMMIT'); return; }
    const leadMs = effectiveLeadMinutes(reminder.lead_minutes, config.GRACE_PERIOD_MINUTES) * 60_000;
    const endAt = new Date(next.getTime() + config.GRACE_PERIOD_MINUTES * 60_000);
    await client.query(
      `INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state) VALUES ($1,$2,$3,$4,$5,'scheduled')
       ON CONFLICT (reminder_id,due_at) WHERE state <> 'ended' DO NOTHING`,
      [randomUUID(), row.reminder_id, next, new Date(next.getTime() - leadMs), endAt],
    );
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function finish(row: Claimed, reason: 'timeout'|'missed'|'failed', retry = false, attempt = 1): Promise<void> {
  if (retry && new Date() < row.end_at && attempt < 7) {
    const retryAt = new Date(Date.now() + nextRetrySeconds(attempt) * 1000);
    await pool.query('UPDATE occurrences SET claimed_action=NULL,claim_until=$2 WHERE id=$1 AND claimed_action=$3 AND state <> \'ended\'', [row.id, retryAt, row.claimed_action]);
    return;
  }
  const ended = await pool.query(
    "UPDATE occurrences SET state='ended',end_reason=$2,claimed_action=NULL,claim_until=NULL WHERE id=$1 AND claimed_action=$3 AND state <> 'ended'",
    [row.id, reason, row.claimed_action],
  );
  if (ended.rowCount === 0) return;
  await createFollowingOccurrence(row);
}

async function process(row: Claimed): Promise<void> {
  const timestamp = Math.max(Math.floor(Date.now() / 1000), Number(row.last_timestamp));
  if (row.claimed_action === 'missed') {
    await addPushLog(row, 'start', null, 'skipped', 'missed_after_grace_period');
    await finish(row, 'missed');
    return;
  }

  if (row.claimed_action === 'start') {
    if (!row.push_to_start_token) {
      await addPushLog(row, 'start', null, 'skipped', 'push_to_start_token_missing');
      await pool.query("UPDATE occurrences SET claim_until=$2 WHERE id=$1 AND claimed_action='start' AND state='scheduled'", [row.id, row.end_at]);
      return;
    }
    const payload = startPayload({ timestamp, reminderID: row.reminder_id, title: row.title,
      emoji: row.emoji, startAt: row.start_at, dueAt: row.due_at, endAt: row.end_at, timeZone: row.time_zone,
      sender: row.sender_username });
    const result = await sendLiveActivityPush(row.apns_environment, row.push_to_start_token, payload, Math.floor(row.end_at.getTime() / 1000));
    await addPushLog(row, 'start', result, result.ok ? 'sent' : 'failed');
    if (result.ok) {
      const nextState = row.due_at.getTime() <= timestamp * 1000 ? 'alerted' : 'started';
      await pool.query("UPDATE occurrences SET state=$3,last_timestamp=$2,claimed_action=NULL,claim_until=NULL WHERE id=$1 AND state='scheduled' AND claimed_action='start'", [row.id, timestamp, nextState]);
    } else if (result.retryable) {
      const count = await pool.query<{ count: string }>("SELECT count(*) FROM push_log WHERE occurrence_id=$1 AND kind='start'", [row.id]);
      await finish(row, 'failed', true, Number(count.rows[0].count));
    } else {
      if (result.status === 410 || result.reason === 'BadDeviceToken') {
        await pool.query('UPDATE devices SET push_to_start_token=NULL,token_updated_at=now() WHERE id=$1', [row.device_id]);
      }
      await finish(row, 'failed');
    }
    return;
  }

  if (row.claimed_action === 'due') {
    if (!row.update_token) {
      await addPushLog(row, 'due', null, 'skipped', 'activity_update_token_missing');
      // Keep it started; the next scheduler tick will see the token after iOS
      // reports it and send the due update.
      await pool.query("UPDATE occurrences SET claim_until=$2 WHERE id=$1 AND claimed_action='due' AND state='started'", [row.id, row.end_at]);
      return;
    }
    const result = await sendLiveActivityPush(row.apns_environment, row.update_token,
      duePayload(timestamp, row.title, row.due_at, row.start_at), Math.floor(row.end_at.getTime() / 1000));
    await addPushLog(row, 'due', result, result.ok ? 'sent' : 'failed');
    if (result.ok) await pool.query("UPDATE occurrences SET state='alerted',last_timestamp=$2,claimed_action=NULL,claim_until=NULL WHERE id=$1 AND state='started' AND claimed_action='due'", [row.id, timestamp]);
    else {
      if (result.status === 410 || result.reason === 'BadDeviceToken') {
        await pool.query('UPDATE occurrences SET update_token=NULL WHERE id=$1', [row.id]);
        await pool.query('UPDATE devices SET push_to_start_token=NULL,token_updated_at=now() WHERE id=$1', [row.device_id]);
      }
      const count = await pool.query<{ count: string }>("SELECT count(*) FROM push_log WHERE occurrence_id=$1 AND kind='due'", [row.id]);
      if (!result.retryable) await pool.query("UPDATE occurrences SET state='alerted',claimed_action=NULL,claim_until=NULL WHERE id=$1 AND state='started' AND claimed_action='due'", [row.id]);
      else await finish(row, 'failed', true, Number(count.rows[0].count));
    }
    return;
  }

  if (row.claimed_action === 'end') {
    if (!row.update_token) {
      await addPushLog(row, 'end', null, 'skipped', 'activity_update_token_missing');
      await finish(row, 'timeout');
      return;
    }
    const result = await sendLiveActivityPush(row.apns_environment, row.update_token,
      endPayload(timestamp, row.due_at, row.start_at, 'timeout'), Math.floor(Date.now() / 1000) + 60);
    await addPushLog(row, 'end', result, result.ok ? 'sent' : 'failed');
    if (!result.ok && (result.status === 410 || result.reason === 'BadDeviceToken')) {
      await pool.query('UPDATE occurrences SET update_token=NULL WHERE id=$1', [row.id]);
      await pool.query('UPDATE devices SET push_to_start_token=NULL,token_updated_at=now() WHERE id=$1', [row.device_id]);
    }
    if (!result.ok && result.retryable) {
      const count = await pool.query<{ count: string }>("SELECT count(*) FROM push_log WHERE occurrence_id=$1 AND kind='end'", [row.id]);
      await finish(row, 'timeout', true, Number(count.rows[0].count));
    } else {
      const ended = await pool.query("UPDATE occurrences SET state='ended',end_reason='timeout',last_timestamp=$2,claimed_action=NULL,claim_until=NULL WHERE id=$1 AND state IN ('started','alerted') AND claimed_action='end'", [row.id, timestamp]);
      if (ended.rowCount) await createFollowingOccurrence(row);
    }
  }
}

export async function runSchedulerTick(now = new Date()): Promise<void> {
  for (let processed = 0; processed < 25; processed += 1) {
    const row = await claimOne(processed === 0 ? now : new Date());
    if (!row) break;
    await process(row);
  }
}

export function startScheduler(onError: (error: unknown) => void = (error) => console.error('Scheduler tick failed', error)): NodeJS.Timeout {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await runSchedulerTick(); }
    catch (error) { onError(error); }
    finally { running = false; }
  }, config.SCHEDULER_INTERVAL_MS);
  timer.unref();
  void runSchedulerTick().catch(onError);
  return timer;
}
