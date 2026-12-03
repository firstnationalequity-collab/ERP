// Liveness and readiness (M10 item 4).
//   GET /api/v1/health  — the process answers (liveness: restart the container if this fails).
//   GET /api/v1/ready   — the database answers, every migration in this build is applied and none is unknown,
//                         and pg-boss is running (readiness: send traffic only when 200).
// Neither needs a login; neither reveals versions, hosts, errors or counts beyond what an operator needs.
import { Router } from 'express';
import { pool } from '../db/client';
import { migrationStatus } from '../db/migrate';
import { jobsRunning } from '../jobs/runner';
import { logger } from './logger';

type Check = 'ok' | 'fail';

export interface ReadinessDeps {
  /** Default: pg-boss started by this process (jobs/runner). */
  jobsRunning: () => boolean;
}

const DB_TIMEOUT_MS = 2000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms).unref()),
  ]);
}

export async function readiness(deps: ReadinessDeps): Promise<{ ready: boolean; checks: Record<'database' | 'migrations' | 'jobs', Check>; pendingMigrations?: number; unknownMigrations?: number }> {
  let database: Check = 'fail';
  let migrations: Check = 'fail';
  let pending: number | undefined;
  let unknown: number | undefined;
  try {
    await withTimeout(pool.query('SELECT 1'), DB_TIMEOUT_MS);
    database = 'ok';
    const status = await withTimeout(migrationStatus(pool), DB_TIMEOUT_MS);
    pending = status.pending.length;
    unknown = status.unknown.length;
    migrations = pending === 0 && unknown === 0 ? 'ok' : 'fail';
  } catch (err) {
    logger.warn({ err }, 'Readiness check: database not reachable');
  }
  const jobs: Check = deps.jobsRunning() ? 'ok' : 'fail';
  const ready = database === 'ok' && migrations === 'ok' && jobs === 'ok';
  return {
    ready,
    checks: { database, migrations, jobs },
    ...(migrations === 'fail' && pending !== undefined ? { pendingMigrations: pending, unknownMigrations: unknown } : {}),
  };
}

export function healthRouter(deps: ReadinessDeps = { jobsRunning }): Router {
  const r = Router();
  r.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok', time: new Date().toISOString() });
  });
  r.get('/ready', (_req, res, next) => {
    readiness(deps)
      .then((result) => {
        res.set('Cache-Control', 'no-store').status(result.ready ? 200 : 503).json({ status: result.ready ? 'ready' : 'not_ready', ...result });
      })
      .catch(next);
  });
  return r;
}
