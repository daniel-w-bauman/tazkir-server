import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;
if (!config.databaseUrl && config.NODE_ENV !== 'test') {
  throw new Error('DATABASE_URL is required');
}

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export async function closeDatabase(): Promise<void> {
  await pool.end();
}
