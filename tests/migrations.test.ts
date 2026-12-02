import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

describe('initial database migration', () => {
  it('creates the expected relational schema and permits replacement occurrences', async () => {
    const db = new PGlite();
    try {
      const sql = await readFile(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8');
      await db.exec(sql);
      await db.query(`INSERT INTO devices (id,secret_hash,time_zone,apns_environment,app_version)
        VALUES ('00000000-0000-4000-8000-000000000001','hash','UTC','sandbox','test')`);
      await db.query(`INSERT INTO reminders (id,device_id,title,local_date_time,time_zone,recurrence_type,is_active,bundled_id,style)
        VALUES ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','A','2026-12-03 08:00','UTC','none',true,'x','parade')`);
      await db.query(`INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state)
        VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000002','2026-12-03 08:00Z','2026-12-03 08:00Z','2026-12-03 09:00Z','scheduled')`);
      await db.query(`UPDATE occurrences SET state='ended',end_reason='cancelled' WHERE id='00000000-0000-4000-8000-000000000003'`);
      await db.query(`INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state)
        VALUES ('00000000-0000-4000-8000-000000000004','00000000-0000-4000-8000-000000000002','2026-12-03 08:00Z','2026-12-03 08:00Z','2026-12-03 09:00Z','scheduled')`);
      await db.query(`INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state)
        VALUES ('00000000-0000-4000-8000-000000000006','00000000-0000-4000-8000-000000000002','2026-12-04 08:00Z','2026-12-04 08:00Z','2026-12-04 09:00Z','scheduled')
        ON CONFLICT (reminder_id,due_at) WHERE state <> 'ended' DO NOTHING`);
      await expect(db.query(`INSERT INTO occurrences (id,reminder_id,due_at,start_at,end_at,state)
        VALUES ('00000000-0000-4000-8000-000000000005','00000000-0000-4000-8000-000000000002','2026-12-03 08:00Z','2026-12-03 08:00Z','2026-12-03 09:00Z','scheduled')`)).rejects.toThrow();
      const rows = await db.query<{ state: string }>("SELECT state FROM occurrences WHERE state <> 'ended'");
      expect(rows.rows).toHaveLength(2);
    } finally { await db.close(); }
  });
});
