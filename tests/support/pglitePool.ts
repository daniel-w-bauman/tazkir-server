import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

/**
 * A minimal `pg.Pool` stand-in backed by in-process PGlite, so route tests can
 * run the real SQL without a Postgres server. PGlite is a single connection;
 * tests issue requests one at a time, so transactions don't interleave.
 */
export function createPglitePool() {
  const db = new PGlite();
  const query = async (text: string, params: unknown[] = []) => {
    const result = await db.query<Record<string, unknown>>(text, params);
    const rowCount = result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0);
    return { rows: result.rows, rowCount };
  };
  const pool = {
    query,
    connect: async () => ({ query, release: () => {} }),
    end: async () => { await db.close(); },
  };
  return { db, pool };
}

export async function migrate(db: PGlite): Promise<void> {
  const dir = new URL('../../migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file, dir), 'utf8'));
  }
}
