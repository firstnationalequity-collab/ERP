import type { BatchReleaseChecks, BatchReleaseDto, ErrorCode, QaDecisionRequest, QaLotDto } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { transition } from '../../core/transition/transition';
import { getLot, lockLotForDecision, LOT_TABLE, lotIdsByStatus, lotsByIds } from '../../engines/inventory';
import { batchForQa, batchesAwaitingQa, lockBatchForQa, recordBatchQaStatus, verifiedLotForQa } from '../production/qa-refs.service';
import { getQaLot, qaLotDtos, QaLotMoves, QA_REJECT_KEY, QA_RELEASE_KEY } from './lots.service';
import { insertLotRejection } from './lots.repo';
import * as repo from './releases.repo';

const releaseRules: [keyof BatchReleaseChecks, ErrorCode, string][] = [
  ['batchClosed', 'BATCH_NOT_CLOSED', 'Close the batch before QA release'],
  ['independent', 'SEGREGATION_OF_DUTIES', 'An output, close or QC signer cannot release the batch'],
  ['notExpired', 'LOT_EXPIRED', 'The finished-goods lot has expired'],
  ['deviationsClosed', 'OPEN_DEVIATIONS', 'Close every batch deviation before release'],
  ['currentBmr', 'BMR_REQUIRED', 'Generate the current BMR before release'],
  ['noOpenOos', 'OOS_OPEN', 'The lot has an open OOS investigation'],
  ['allResults', 'QC_RESULTS_INCOMPLETE', 'Every pinned test needs a valid result'],
  ['allReviewed', 'QC_RESULTS_NOT_REVIEWED', 'Review all latest results before release'],
  ['allPassing', 'QC_TEST_FAILED', 'Every latest result must pass'],
  ['lotReady', 'INVALID_TRANSITION', 'The FG lot is not ready for QA release'],
];

async function describeBatch(q: Queryable, auth: AuthContext, order: NonNullable<Awaited<ReturnType<typeof batchForQa>>>): Promise<BatchReleaseDto> {
  const lotId = await verifiedLotForQa(q, order.id);
  const lot = lotId ? await getLot(q, auth.companyId, lotId) : null;
  return {
    orderId: order.id, batchNo: order.batchNo, status: order.status, lotId,
    lotNo: lot?.lotNo ?? null, lotStatus: lot?.status ?? null, checks: await repo.batchReleaseChecks(q, order.id, auth.userId),
  };
}

export async function releaseQueue(auth: AuthContext): Promise<BatchReleaseDto[]> {
  const rows = await batchesAwaitingQa(db, auth.companyId);
  return Promise.all(rows.map((row) => describeBatch(db, auth, row)));
}

export async function decideBatch(auth: AuthContext, orderId: string, decision: 'RELEASED_FOR_SALE' | 'REJECTED', input: QaDecisionRequest, meta: RequestMeta): Promise<BatchReleaseDto> {
  const releasing = decision === 'RELEASED_FOR_SALE';
  const meaning = releasing ? 'RELEASED' : 'REJECTED';
  const key = releasing ? QA_RELEASE_KEY : QA_REJECT_KEY;
  if (!auth.permissions.has(key)) throw new AppError('FORBIDDEN', 'You do not have permission for this QA decision', { permission: key });
  if (input.signature.meaning !== meaning) throw new AppError('VALIDATION_FAILED', `Sign this decision as ${meaning}`);
  const check = async (tx: Tx) => {
    const batch = await lockBatchForQa(tx, auth.companyId, orderId);
    if (!batch) throw new AppError('NOT_FOUND', 'Batch not found');
    if (batch.status !== 'AWAITING_QA') {
      if (batch.status === 'RELEASED_FOR_SALE' || batch.status === 'REJECTED') throw new AppError('INVALID_TRANSITION', 'QA has already decided this batch');
      throw new AppError('BATCH_NOT_CLOSED', 'Close the batch before the QA decision');
    }
    const lotId = await verifiedLotForQa(tx, orderId);
    if (!lotId) throw new AppError('OUTPUT_NOT_VERIFIED', 'The batch has no verified output lot');
    const lot = await lockLotForDecision(tx, auth.companyId, lotId);
    const checklist = await repo.batchReleaseChecks(tx, orderId, auth.userId);
    if (releasing) {
      const failure = releaseRules.find(([field]) => !checklist[field]);
      if (failure) throw new AppError(failure[1], failure[2], { checklist });
    } else {
      if (lot.status !== 'UNDER_TEST' && lot.status !== 'HOLD') throw new AppError('INVALID_TRANSITION', 'QA rejects an FG lot on hold or under test');
      if (!checklist.noOpenOos) throw new AppError('OOS_OPEN', 'Resolve the OOS investigation before rejecting the FG lot');
    }
    return lot;
  };
  await withTransaction(txContext(auth), check);
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const lot = await check(tx);
    const sig = await recordSignature(tx, proof, { table: LOT_TABLE, id: lot.id }, [meaning]);
    await repo.insertBatchDecision(tx, { orderId, lotId: lot.id, decision, esignId: sig.id });
    if (releasing && lot.status === 'HOLD') {
      // A passing retest never lifts a hold by itself. The signed QA decision records the lift before release.
      await transition(tx, QaLotMoves, { entityId: lot.id, to: 'UNDER_TEST', actor: auth, signature: sig });
    }
    if (!releasing) {
      await insertLotRejection(tx, {
        lotId: lot.id, fromStatus: lot.status === 'HOLD' ? 'HOLD' : 'UNDER_TEST',
        reasonCategory: 'OTHER', description: null, reason: sig.reason, esignId: sig.id,
      });
    }
    await transition(tx, QaLotMoves, { entityId: lot.id, to: meaning, actor: auth, signature: sig });
    await recordBatchQaStatus(tx, auth, orderId, decision, sig.reason);
  });
  return describeBatch(db, auth, (await batchForQa(db, auth.companyId, orderId))!);
}

export async function returnLotsOnHold(auth: AuthContext): Promise<QaLotDto[]> {
  const ids = await lotIdsByStatus(db, auth.companyId, ['HOLD'], 2000);
  const all = await lotsByIds(db, auth.companyId, ids);
  return qaLotDtos(db, auth.companyId, [...all.values()].filter((lot) => lot.source === 'SALES_RETURN'));
}

export async function decideReturn(auth: AuthContext, lotId: string, meaning: 'RELEASED' | 'REJECTED', input: QaDecisionRequest, meta: RequestMeta): Promise<QaLotDto> {
  const key = meaning === 'RELEASED' ? QA_RELEASE_KEY : QA_REJECT_KEY;
  if (!auth.permissions.has(key)) throw new AppError('FORBIDDEN', 'You do not have permission for this return lot decision', { permission: key });
  if (input.signature.meaning !== meaning) throw new AppError('VALIDATION_FAILED', `Sign this decision as ${meaning}`);
  const check = async (tx: Tx) => {
    const lot = await lockLotForDecision(tx, auth.companyId, lotId);
    if (lot.source !== 'SALES_RETURN' || lot.status !== 'HOLD') throw new AppError('INVALID_TRANSITION', 'This action requires a customer return lot on HOLD');
    return lot;
  };
  await withTransaction(txContext(auth), check);
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const lot = await check(tx);
    const sig = await recordSignature(tx, proof, { table: LOT_TABLE, id: lot.id }, [meaning]);
    if (meaning === 'REJECTED') {
      await insertLotRejection(tx, {
        lotId: lot.id, fromStatus: 'HOLD', reasonCategory: 'OTHER', description: null, reason: sig.reason, esignId: sig.id,
      });
    }
    await transition(tx, QaLotMoves, { entityId: lot.id, to: meaning, actor: auth, signature: sig });
  });
  return getQaLot(auth, lotId);
}
