import { DeviationStatus, type CloseDeviationRequest, type DeviationDto, type RaiseDeviationRequest, type ReviewDeviationRequest } from '@albert/shared';
import { db, withTransaction, type Queryable } from '../../db/client';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { lockBatchForQa, qaBatchesByIds } from '../production/qa-refs.service';
import * as repo from './deviations.repo';

const TABLE = 'qa.deviations';
export const MANAGE_DEVIATION = 'qa.deviation.manage';
export const CLOSE_DEVIATION = 'qa.deviation.close';
const moves = defineTransitions<DeviationStatus>({
  entityTable: TABLE, statuses: DeviationStatus,
  moves: [
    { from: null, to: 'OPEN', permission: MANAGE_DEVIATION },
    { from: 'OPEN', to: 'UNDER_REVIEW', permission: MANAGE_DEVIATION },
    { from: 'UNDER_REVIEW', to: 'CLOSED', permission: CLOSE_DEVIATION, esign: ['APPROVED'], reasonRequired: true },
  ],
});

export { hasClosedYieldDeviation } from './deviations.repo';

/** For production (0077): the batch's OPEN deviations, newest first. */
export async function openDeviationsOfBatch(q: Queryable, companyId: string, orderId: string) {
  return (await repo.listDeviations(q, companyId, orderId))
    .filter((d) => d.status === 'OPEN')
    .map((d) => ({ id: d.id, docNo: d.docNo, category: d.category, description: d.description }));
}

/** For production (0077): refuses unless the deviation is an OPEN deviation of the batch. */
export async function assertOpenDeviationOfBatch(q: Queryable, companyId: string, orderId: string, deviationId: string): Promise<{ id: string; docNo: string }> {
  const d = await repo.findDeviation(q, companyId, deviationId);
  if (!d || d.orderId !== orderId || d.status !== 'OPEN') {
    throw new AppError('DEVIATION_NOT_OPEN', `Deviation ${d?.docNo ?? deviationId} is not an OPEN deviation of this batch`, {
      deviationId,
      status: d?.status ?? null,
    });
  }
  return { id: d.id, docNo: d.docNo };
}

/** For production reports (0077): doc numbers of deviations by id. */
export async function deviationDocNos(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(ids)) {
    const d = await repo.findDeviation(q, companyId, id);
    if (d) out.set(id, d.docNo);
  }
  return out;
}
export const deviationsForBatch = repo.listDeviations;

function toDto(row: repo.DeviationRow, batchNo: string): DeviationDto {
  const { companyId, closeEsignId, updatedAt, updatedBy, ...data } = row;
  return { ...data, batchNo, createdAt: data.createdAt.toISOString(), closedAt: data.closedAt?.toISOString() ?? null };
}

export async function listDeviations(auth: AuthContext, orderId?: string): Promise<DeviationDto[]> {
  const rows = await repo.listDeviations(db, auth.companyId, orderId);
  const orders = await qaBatchesByIds(db, auth.companyId, [...new Set(rows.map((r) => r.orderId))]);
  const numbers = new Map(orders.map((order) => [order.id, order.batchNo]));
  return rows.map((row) => toDto(row, numbers.get(row.orderId) ?? row.orderId));
}

export async function getDeviation(auth: AuthContext, id: string): Promise<DeviationDto> {
  const row = await repo.findDeviation(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Deviation not found');
  const [order] = await qaBatchesByIds(db, auth.companyId, [row.orderId]);
  return toDto(row, order?.batchNo ?? row.orderId);
}

export async function raiseDeviation(auth: AuthContext, input: RaiseDeviationRequest): Promise<DeviationDto> {
  return withTransaction(txContext(auth), async (tx) => {
    const batch = await lockBatchForQa(tx, auth.companyId, input.orderId);
    if (!batch) throw new AppError('NOT_FOUND', 'Batch not found');
    const row = await repo.insertDeviation(tx, { ...input, docNo: await nextDocNo(tx, 'DEVIATION'), status: 'OPEN' });
    await recordInitialStatus(tx, moves, { entityId: row.id, to: 'OPEN', actor: auth });
    return toDto(row, batch.batchNo);
  });
}

export async function reviewDeviation(auth: AuthContext, id: string, input: ReviewDeviationRequest): Promise<DeviationDto> {
  return withTransaction(txContext(auth), async (tx) => {
    const row = await repo.findDeviation(tx, auth.companyId, id);
    if (!row) throw new AppError('NOT_FOUND', 'Deviation not found');
    const batch = await lockBatchForQa(tx, auth.companyId, row.orderId);
    await transition(tx, moves, {
      entityId: id, to: 'UNDER_REVIEW', actor: auth,
      alsoSet: { impact_assessment: input.impactAssessment, capa: input.capa },
    });
    return toDto((await repo.findDeviation(tx, auth.companyId, id))!, batch!.batchNo);
  });
}

export async function closeDeviation(auth: AuthContext, id: string, input: CloseDeviationRequest, meta: RequestMeta): Promise<DeviationDto> {
  const check = async (q: typeof db) => {
    const row = await repo.findDeviation(q, auth.companyId, id);
    if (!row) throw new AppError('NOT_FOUND', 'Deviation not found');
    if (row.createdBy === auth.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'The raiser cannot close the deviation');
    if (row.status !== 'UNDER_REVIEW') throw new AppError('INVALID_TRANSITION', 'Review the deviation before closing it');
    return row;
  };
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Close with the meaning APPROVED');
  const row = await check(db);
  const proof = await verifySignature(auth, input.signature, meta);
  return withTransaction(txContext(auth, proof.reason), async (tx) => {
    const batch = await lockBatchForQa(tx, auth.companyId, row.orderId);
    const sig = await recordSignature(tx, proof, { table: TABLE, id }, ['APPROVED']);
    await transition(tx, moves, {
      entityId: id, to: 'CLOSED', actor: auth, signature: sig,
      alsoSet: { conclusion: sig.reason, closed_by: auth.userId, close_esign_id: sig.id },
    });
    return toDto((await repo.findDeviation(tx, auth.companyId, id))!, batch!.batchNo);
  });
}
