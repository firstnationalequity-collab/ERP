// Nightly lot status by date (M4 task 5; architecture §4 "Lot status"; build plan M4; migration 0041).
//   APPROVED   → EXPIRED     expiry date reached (expiry wins when both dates are reached)
//   APPROVED   → RETEST_DUE  retest date reached; opens a RETEST sample request when the lot still has stock
//   RETEST_DUE → EXPIRED     expiry date reached; cancels the lot's OPEN RETEST request
//   RELEASED   → EXPIRED     FG / return lot, expiry date reached (0042; QA then rejects it)
// Statuses only: issue, reservation and dispatch already refuse a lot whose date is reached (0035). One transaction
// per lot, as the SYSTEM user, so one bad lot does not stop the others. Running it twice changes nothing.
import { Decimal } from 'decimal.js';
import type { LotStatus } from '@albert/shared';
import { db, SYSTEM_USER_ID, withTransaction } from '../db/client';
import { companyToday } from '../core/dates';
import { logger } from '../core/logger';
import { systemActor } from '../core/transition/transition';
import { lotsWithDatesReached, markLotByDate } from '../engines/inventory';
import { cancelRetestSampleRequests, openRetestSampleRequest } from '../modules/qc/sample-requests.service';

export interface LotDateResult {
  lotId: string;
  lotNo: string;
  from: LotStatus;
  to: LotStatus;
  /** The RETEST sample request opened, if any. */
  sampleRequestId: string | null;
  /** OPEN RETEST requests cancelled because the lot expired first. */
  cancelledRequests: number;
}

export interface LotDateSweep {
  today: string;
  changed: LotDateResult[];
  failed: { lotId: string; error: string }[];
}

export async function runLotDateSweep(today: string = companyToday()): Promise<LotDateSweep> {
  const out: LotDateSweep = { today, changed: [], failed: [] };
  for (const lot of await lotsWithDatesReached(db, today)) {
    try {
      const actor = systemActor(lot.companyId);
      const done = await withTransaction({ userId: SYSTEM_USER_ID, companyId: lot.companyId, reason: 'Nightly lot dates job' }, async (tx) => {
        const move = await markLotByDate(tx, actor, lot.id, today);
        if (!move) return null;
        let sampleRequestId: string | null = null;
        let cancelledRequests = 0;
        if (move.to === 'RETEST_DUE' && new Decimal(move.onHand).gt(0)) {
          sampleRequestId = (await openRetestSampleRequest(tx, actor, { lotId: move.lotId, statusHistoryId: move.historyId })).id;
        }
        if (move.from === 'RETEST_DUE' && move.to === 'EXPIRED') {
          cancelledRequests = await cancelRetestSampleRequests(tx, actor, { lotId: move.lotId, reason: 'Lot expired before the re-test sample was taken' });
        }
        return { lotId: move.lotId, lotNo: move.lotNo, from: move.from, to: move.to, sampleRequestId, cancelledRequests };
      });
      if (done) out.changed.push(done);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      out.failed.push({ lotId: lot.id, error });
      logger.error({ lotId: lot.id, err }, 'Nightly lot dates job: lot not updated');
    }
  }
  return out;
}
