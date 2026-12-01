// QA lot decisions (architecture §4 lot table; owner decision 2026-11-30; 0042).
//
// rejectExpiredLot(): the QA Manager (qa.lot.reject_fg) moves an EXPIRED finished-goods or customer-return lot to
// REJECTED with their own e-signature on the lot (meaning REJECTED), reason category EXPIRED, description optional.
// Then the normal witnessed DESTROY / RETURN_TO_VENDOR applies (0020). A material lot is the QC Manager's
// (MATERIAL_LOT_QC_DECIDES; qc dispositions.service.ts). EXPIRED never moves back to APPROVED / RELEASED and the expiry
// date is never extended. The database (0042) re-checks every rule. HOLD → REJECTED and release are M7.
import { LotStatus, type Page, type QaLotDto, type QaLotListQuery, type QaRejectLotRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { defineTransitions, transition } from '../../core/transition/transition';
import { recordSignature, verifySignature, type SignatureProof } from '../../core/esign/esign.service';
import { userNames } from '../../core/access/access.service';
import { getLot, LOT_TABLE, lockLotForDecision, lotIdsByStatus, lotsByIds, onHandOfLots, type Lot } from '../../engines/inventory';
import { qcItems, type QcItemRef } from '../masters/qc-refs.service';
import * as repo from './lots.repo';

export const QA_REJECT_KEY = 'qa.lot.reject_fg' as const;
export const QA_RELEASE_KEY = 'qa.batch.release' as const;

/** QA lot dispositions and the signed lift of an FG hold following a passing retest. */
export const QaLotMoves = defineTransitions<LotStatus>({
  entityTable: LOT_TABLE,
  statuses: LotStatus,
  moves: [
    { from: 'EXPIRED', to: 'REJECTED', permission: QA_REJECT_KEY, esign: ['REJECTED'], reasonRequired: true },
    { from: 'UNDER_TEST', to: 'REJECTED', permission: QA_REJECT_KEY, esign: ['REJECTED'], reasonRequired: true },
    { from: 'HOLD', to: 'REJECTED', permission: QA_REJECT_KEY, esign: ['REJECTED'], reasonRequired: true },
    { from: 'UNDER_TEST', to: 'RELEASED', permission: QA_RELEASE_KEY, esign: ['RELEASED'] },
    { from: 'HOLD', to: 'RELEASED', permission: QA_RELEASE_KEY, esign: ['RELEASED'], reasonRequired: true },
    { from: 'HOLD', to: 'UNDER_TEST', permission: QA_RELEASE_KEY, esign: ['RELEASED'], reasonRequired: true },
  ],
});

const kindOf = (lot: Lot, item: QcItemRef | undefined): 'FG' | 'RETURN' | 'MATERIAL' =>
  lot.source === 'SALES_RETURN' ? 'RETURN' : item?.type === 'FG' ? 'FG' : 'MATERIAL';

export async function qaLotDtos(q: Queryable, companyId: string, lots: Lot[]): Promise<QaLotDto[]> {
  const items = await qcItems(q, companyId, lots.map((l) => l.itemId));
  const rejections = await repo.rejectionsOfLots(q, companyId, lots.map((l) => l.id));
  const names = await userNames(q, [...new Set(rejections.map((r) => r.decidedBy))]);
  const onHand = await onHandOfLots(q, companyId, lots.map((l) => l.id));
  return lots.map((lot): QaLotDto => {
      const item = items.get(lot.itemId);
      const r = rejections.filter((x) => x.lotId === lot.id).at(-1);
      return {
        lotId: lot.id,
        lotNo: lot.lotNo,
        lotStatus: lot.status,
        itemId: lot.itemId,
        itemCode: item?.code ?? '',
        itemName: item?.name ?? '',
        kind: kindOf(lot, item) === 'RETURN' ? 'RETURN' : 'FG',
        expiryDate: lot.expiryDate,
        onHand: onHand.get(lot.id) ?? '0.0000',
        rejection: r
          ? {
              id: r.id,
              reasonCategory: r.reasonCategory,
              description: r.description,
              reason: r.reason,
              decidedBy: r.decidedBy,
              decidedByName: names.get(r.decidedBy) ?? r.decidedBy,
              decidedAt: r.decidedAt.toISOString(),
            }
          : null,
      };
  });
}

/** EXPIRED finished-goods and return lots waiting for QA's rejection. Material lots are in QC → Lot disposition. */
export async function listExpiredLots(auth: AuthContext, query: QaLotListQuery): Promise<Page<QaLotDto>> {
  const ids = await lotIdsByStatus(db, auth.companyId, ['EXPIRED'], 2000);
  const all = [...(await lotsByIds(db, auth.companyId, ids)).values()].sort((x, y) => (BigInt(x.id) < BigInt(y.id) ? -1 : 1));
  const items = await qcItems(db, auth.companyId, all.map((l) => l.itemId));
  const search = query.search?.toLowerCase();
  const mine = all.filter((l) => {
    if (kindOf(l, items.get(l.itemId)) === 'MATERIAL') return false;
    if (!search) return true;
    const it = items.get(l.itemId);
    return [l.lotNo, it?.code ?? '', it?.name ?? ''].some((s) => s.toLowerCase().includes(search));
  });
  const page = mine.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
  return { items: await qaLotDtos(db, auth.companyId, page), total: mine.length, page: query.page, pageSize: query.pageSize };
}

export async function getQaLot(auth: AuthContext, lotId: string): Promise<QaLotDto> {
  const lot = await getLot(db, auth.companyId, lotId);
  const item = (await qcItems(db, auth.companyId, [lot.itemId])).get(lot.itemId);
  if (kindOf(lot, item) === 'MATERIAL') {
    throw new AppError('MATERIAL_LOT_QC_DECIDES', `Lot ${lot.lotNo} is a material lot: see QC → Lot disposition`, { lotId: lot.id, lotNo: lot.lotNo });
  }
  const [dto] = await qaLotDtos(db, auth.companyId, [lot]);
  return dto!;
}

export async function rejectExpiredLot(auth: AuthContext, lotId: string, input: QaRejectLotRequest, meta: RequestMeta): Promise<QaLotDto> {
  if (!auth.permissions.has(QA_REJECT_KEY)) {
    throw new AppError('FORBIDDEN', 'You do not have permission to reject finished-goods or return lots', { permission: QA_REJECT_KEY });
  }
  if (input.signature.meaning !== 'REJECTED') throw new AppError('VALIDATION_FAILED', 'This decision is signed with the meaning REJECTED');
  const check = async (tx: Tx): Promise<Lot> => {
    const lot = await lockLotForDecision(tx, auth.companyId, lotId);
    const item = (await qcItems(tx, auth.companyId, [lot.itemId])).get(lot.itemId);
    const details = { lotId: lot.id, lotNo: lot.lotNo, status: lot.status };
    if (kindOf(lot, item) === 'MATERIAL') {
      throw new AppError('MATERIAL_LOT_QC_DECIDES', `Lot ${lot.lotNo} is a material lot: the QC Manager rejects it`, details);
    }
    if (lot.status !== 'EXPIRED') {
      throw new AppError('INVALID_TRANSITION', `Lot ${lot.lotNo} is ${lot.status}; QA rejects an EXPIRED lot here (HOLD rejection comes with M7)`, details);
    }
    if (lot.expiryDate === null || lot.expiryDate > companyToday()) {
      throw new AppError('LOT_NOT_EXPIRED', `Lot ${lot.lotNo} has not reached its expiry date`, details);
    }
    return lot;
  };
  // Refuse before asking for the password, then again under lock.
  await withTransaction(txContext(auth), check);
  const proof: SignatureProof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, `QA rejection of expired lot ${lotId}: ${input.signature.reason}`), async (tx) => {
    const lot = await check(tx);
    const sig = await recordSignature(tx, proof, { table: LOT_TABLE, id: lot.id }, ['REJECTED']);
    await repo.insertLotRejection(tx, {
      lotId: lot.id,
      fromStatus: 'EXPIRED',
      reasonCategory: input.category,
      description: input.description ?? null,
      reason: sig.reason,
      esignId: sig.id,
    });
    await transition(tx, QaLotMoves, { entityId: lot.id, to: 'REJECTED', actor: auth, signature: sig });
  });
  return getQaLot(auth, lotId);
}
