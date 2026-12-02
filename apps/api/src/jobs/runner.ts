// Background jobs on pg-boss (architecture §2: queue in Postgres; pg-boss keeps its own `pgboss` schema, outside the
// business schemas and the hand-written migrations). Started by server.ts; tests call the job functions directly.
import PgBoss from 'pg-boss';
import { databaseUrl, env } from '../config/env';
import { logger } from '../core/logger';
import { dueFbr, runFbrSubmission } from '../modules/finance/fbr.service';
import { runNightly } from './nightly';

export const NIGHTLY_QUEUE = 'nightly-retest-expiry';
/** 00:30 every day, company time zone (Asia/Karachi). */
export const NIGHTLY_CRON = '30 0 * * *';

let boss: PgBoss | null = null;

export async function startJobs(): Promise<void> {
  if (boss) return;
  const b = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss' });
  b.on('error', (err) => logger.error({ err }, 'pg-boss error'));
  await b.start();
  await b.createQueue(NIGHTLY_QUEUE);
  await b.schedule(NIGHTLY_QUEUE, NIGHTLY_CRON, {}, { tz: env.COMPANY_TIMEZONE });
  await b.work(NIGHTLY_QUEUE, async () => {
    await runNightly();
  });
  // Catch up after downtime: the job is idempotent, so one run at start-up is harmless (once per hour at most).
  await b.send(NIGHTLY_QUEUE, {}, { singletonKey: 'startup', singletonSeconds: 3600 });
  if (env.FBR_MODE !== 'off') {
    const dispatchQueue = 'fbr-outbox';
    const submitQueue = 'fbr-submit';
    await b.createQueue(dispatchQueue);
    await b.createQueue(submitQueue, { name: submitQueue, policy: 'stately' });
    await b.work(dispatchQueue, async () => {
      for (const row of await dueFbr()) {
        await b.send(submitQueue, row, { singletonKey: row.id, retryLimit: 2, retryBackoff: true, retryDelay: 30 });
      }
    });
    await b.work<{ id: string; companyId: string }>(submitQueue, async ([job]) => {
      if (job) await runFbrSubmission(job.data);
    });
    await b.schedule(dispatchQueue, '* * * * *');
    await b.send(dispatchQueue, {});
  }
  boss = b;
  logger.info({ queue: NIGHTLY_QUEUE, cron: NIGHTLY_CRON, tz: env.COMPANY_TIMEZONE }, 'Background jobs started');
}

export async function stopJobs(): Promise<void> {
  if (!boss) return;
  const b = boss;
  boss = null;
  await b.stop({ graceful: true });
}
