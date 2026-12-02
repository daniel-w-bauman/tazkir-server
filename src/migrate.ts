import { readdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const migrationsPath = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

try {
  const files = (await readdir(migrationsPath)).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [73012801]);
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      const existing = await client.query('SELECT id FROM schema_migrations WHERE id = $1', [file]);
      if (existing.rowCount === 0) {
        await client.query(await readFile(resolve(migrationsPath, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
      }
      await client.query('COMMIT');
      console.log(`Migration ${file}: ${existing.rowCount === 0 ? 'applied' : 'already applied'}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
} finally {
  await pool.end();
}
