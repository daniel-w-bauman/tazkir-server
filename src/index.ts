import { buildServer } from './app.js';
import { closeDatabase } from './db.js';
import { config } from './config.js';
import { startScheduler } from './scheduler.js';

const app = await buildServer();
const scheduler = startScheduler((error) => app.log.error({ err: error }, 'Scheduler tick failed'));

try {
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
} catch (error) {
  app.log.error(error, 'Failed to start server');
  clearInterval(scheduler);
  await closeDatabase();
  process.exit(1);
}

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'Shutting down');
  clearInterval(scheduler);
  await app.close();
  await closeDatabase();
}

process.once('SIGTERM', () => { void shutdown('SIGTERM').then(() => process.exit(0)); });
process.once('SIGINT', () => { void shutdown('SIGINT').then(() => process.exit(0)); });
