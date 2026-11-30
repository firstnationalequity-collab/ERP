// QA lot decisions API (/api/v1/qa/lots). 0042 (owner 2026-11-30): the QA Manager (qa.lot.reject_fg) rejects an EXPIRED
// finished-goods or return lot with an e-signature (meaning REJECTED), reason category EXPIRED, before the witnessed
// disposal. M7 adds HOLD → REJECTED and release. Rules mirror apps/api/src/db/migrations/0042_expired_lots_lot_move_keys.sql.
import { z } from 'zod';
import { QaRejectCategory, type LotStatus } from '../../enums';
import { ESignRequest } from '../core/esign';

export const QaLotListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
});
export type QaLotListQuery = z.infer<typeof QaLotListQuery>;

export const QaRejectLotRequest = z
  .object({
    category: z.enum(QaRejectCategory),
    description: z.string().trim().min(10, 'Describe what was found (at least 10 characters)').max(2000).optional(),
    signature: ESignRequest,
  })
  .strict();
export type QaRejectLotRequest = z.infer<typeof QaRejectLotRequest>;

/** An expired FG / return lot waiting for QA's rejection, or one QA rejected. */
export interface QaLotDto {
  lotId: string;
  lotNo: string;
  lotStatus: LotStatus;
  itemId: string;
  itemCode: string;
  itemName: string;
  /** FG, or RETURN for a customer-return lot. */
  kind: 'FG' | 'RETURN';
  expiryDate: string | null;
  onHand: string;
  rejection: {
    id: string;
    reasonCategory: QaRejectCategory;
    description: string | null;
    reason: string;
    decidedBy: string;
    decidedByName: string;
    decidedAt: string;
  } | null;
}
