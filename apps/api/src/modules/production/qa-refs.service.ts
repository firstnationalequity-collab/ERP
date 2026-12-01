import { BatchStatus } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { defineTransitions, transition, type Actor } from '../../core/transition/transition';
import { awaitingQa, findOrder, lockOrder, ordersByIds, outputsOf } from './production.repo';

export const batchForQa = (q: Queryable, companyId: string, orderId: string) => findOrder(q, companyId, orderId);
export const lockBatchForQa = (tx: Tx, companyId: string, orderId: string) => lockOrder(tx, companyId, orderId);

export const batchesAwaitingQa = awaitingQa;
export const qaBatchesByIds = ordersByIds;

export async function verifiedLotForQa(q: Queryable, orderId: string): Promise<string | null> {
  const output = (await outputsOf(q, orderId)).find((r) => r.status === 'VERIFIED');
  return output?.lotId ?? null;
}

const qaMoves = defineTransitions<BatchStatus>({
  entityTable: 'prod.production_orders',
  statuses: BatchStatus,
  moves: [
    { from: 'AWAITING_QA', to: 'RELEASED_FOR_SALE', permission: 'qa.batch.release' },
    { from: 'AWAITING_QA', to: 'REJECTED', permission: 'qa.lot.reject_fg', reasonRequired: true },
  ],
});

export const recordBatchQaStatus = (tx: Tx, actor: Actor, entityId: string, to: 'RELEASED_FOR_SALE' | 'REJECTED', reason: string) =>
  transition(tx, qaMoves, { entityId, to, actor, reason });
