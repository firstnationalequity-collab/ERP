// Output / yield with a doer and a checker (/api/v1/prod/orders/:id/outputs; M6 task 5; 0057).
// Quantities and percentages travel as decimal strings (rule 10: never JS floats).
import { z } from 'zod';
import type { ProductionOutputStatus } from '../../enums';
import { ESignRequest } from '../core/esign';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');

/** The doer records the batch's output in the FG item's base unit and signs (meaning PERFORMED). */
export const RecordOutputRequest = z
  .object({
    qty: decimalString(14, 4, 'Output quantity').refine((v) => /[1-9]/.test(v), 'Output quantity must be above zero'),
    /** Where the FG goes (quarantine area / FG store location). */
    locationId: id,
    /** Manufacturing date; default today (Asia/Karachi). Expiry = last day of (mfg month + FG shelf life months − 1) (0058). */
    mfgDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    signature: ESignRequest,
  })
  .strict();
export type RecordOutputRequest = z.infer<typeof RecordOutputRequest>;

/** The checker verifies (meaning REVIEWED: creates the FG lot) or rejects (meaning REJECTED, the signature's reason). */
export const CheckOutputRequest = z.object({ signature: ESignRequest }).strict();
export type CheckOutputRequest = z.infer<typeof CheckOutputRequest>;

export interface ProductionOutputDto {
  id: string;
  movementId: string | null;
  status: ProductionOutputStatus;
  itemId: string;
  itemCode: string;
  qty: string;
  uomCode: string;
  locationId: string;
  mfgDate: string;
  expiryDate: string;
  /** Batch size in the FG item's base unit. */
  theoreticalQty: string;
  yieldPct: string;
  yieldMinPct: string;
  yieldMaxPct: string;
  /** Outside the range: a deviation is needed before the batch is closed. */
  yieldInRange: boolean;
  notes: string | null;
  recordedBy: string;
  recordedByName: string | null;
  recordedAt: string;
  checkedBy: string | null;
  checkedByName: string | null;
  checkedAt: string | null;
  rejectReason: string | null;
  /** Set when verified: the FG lot (QUARANTINE) and its value at output. */
  lotId: string | null;
  lotNo: string | null;
  lotStatus: string | null;
  outputValue: string | null;
}

export interface ProductionOutputsDto {
  /** Newest first. */
  outputs: ProductionOutputDto[];
  /** What must happen before output is recorded; empty = it can be recorded. */
  blockers: string[];
  /** Batch size in the FG item's base unit, and the formula's yield range (null when not set). */
  theoreticalQty: string | null;
  yieldMinPct: string | null;
  yieldMaxPct: string | null;
}
