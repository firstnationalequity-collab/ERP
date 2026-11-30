import { createApp } from './app';
import { env } from './config/env';
import { logger } from './core/logger';
import { pool } from './db/client';
import { startJobs, stopJobs } from './jobs/runner';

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
