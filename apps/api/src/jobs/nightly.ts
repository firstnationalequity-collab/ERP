// The nightly job (00:30 company time): lot statuses by date (M4 task 5), then housekeeping of expired
// Idempotency-Keys (decisions.md 2026-11-17: "purged by purgeExpiredIdempotencyKeys, scheduled with the nightly jobs").
import { purgeExpiredIdempotencyKeys } from '../core/idempotency/idempotency';
import { logger } from '../core/logger';
import { runLotDateSweep, type LotDateSweep } from './lot-dates.job';

export interface NightlyResult {
  lots: LotDateSweep;
  idempotencyKeysPurged: number;
}

export async function runNightly(today?: string): Promise<NightlyResult> {
  const lots = await runLotDateSweep(today);
  const idempotencyKeysPurged = await purgeExpiredIdempotencyKeys();
  const summary = {
    today: lots.today,
    expired: lots.changed.filter((c) => c.to === 'EXPIRED').length,
    retestDue: lots.changed.filter((c) => c.to === 'RETEST_DUE').length,
    retestRequests: lots.changed.filter((c) => c.sampleRequestId !== null).length,
    failed: lots.failed.length,
    idempotencyKeysPurged,
  };
  if (lots.failed.length > 0) logger.error(summary, 'Nightly job finished with failures');
  else logger.info(summary, 'Nightly job finished');
  return { lots, idempotencyKeysPurged };
}
