import { createApp } from './app';
import { env } from './config/env';
import { logger } from './core/logger';
import { pool } from './db/client';
import { migrationsBehind } from './db/migrate';
import { startJobs, stopJobs } from './jobs/runner';

// Dev safety (owner 05-12): never serve a database that lacks this build's migrations (screens would fail on
// missing tables). A database that cannot be reached is not refused here: /ready reports it until it comes up.
try {
  const behind = await migrationsBehind(pool);
  if (behind) {
    console.error(`\n${behind}\n`);
    await pool.end();
    process.exit(1);
  }
} catch (err) {
  logger.warn({ err }, 'Migration check skipped: database not reachable at startup');
}

const server = createApp().listen(env.PORT, () => {
  logger.info(`API listening on http://localhost:${env.PORT}/api/v1`);
  startJobs().catch((err: unknown) => logger.error({ err }, 'Background jobs did not start'));
});

function shutdown(signal: string): void {
  logger.info(`${signal} received, shutting down`);
  server.close(() => {
    void stopJobs()
      .catch((err: unknown) => logger.error({ err }, 'Background jobs did not stop cleanly'))
      .then(() => pool.end())
      .then(() => process.exit(0));
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
