// Stock adjustments and cycle counts (/api/v1/inv/adjustments, /api/v1/inv/cycle-counts; core enhancement 4, 0078).
// Quantities travel as decimal strings (rule 10).
import { z } from 'zod';
import { AbcClass, StockAdjustmentReason, type CycleCountStatus, type LotStatus, type StockAdjustmentStatus } from '../../enums';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const qty = decimalString(14, 4, 'Quantity').refine((v) => /[1-9]/.test(v), 'Quantity must be above zero');
const countQty = decimalString(14, 4, 'Quantity');

/** Reasons a person may choose; COUNT_VARIANCE is given only by a cycle count proposal. */
export const ManualAdjustmentReasons = StockAdjustmentReason.filter((r) => r !== 'COUNT_VARIANCE');

export const StockAdjustmentLineInput = z
  .object({ lotId: id, locationId: id, direction: z.enum(['IN', 'OUT']), qty })
  .strict();

export const StockAdjustmentRequest = z
  .object({
    adjustmentDate: date,
    reasonCode: z.enum(ManualAdjustmentReasons as [string, ...string[]]),
    notes: z.string().trim().max(500).optional(),
    lines: z.array(StockAdjustmentLineInput).min(1, 'Add at least one line').max(200),
  })
  .strict();
export type StockAdjustmentRequest = z.infer<typeof StockAdjustmentRequest>;

export const AdjustmentListQuery = z
  .object({
    status: z.string().optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type AdjustmentListQuery = z.infer<typeof AdjustmentListQuery>;

export interface StockAdjustmentLineDto {
  id: string;
  lineNo: number;
  lotId: string;
  lotNo: string;
  itemCode: string;
  itemName: string;
  uomCode: string;
  locationId: string;
  locationCode: string;
  direction: 'IN' | 'OUT';
  qty: string;
  /** Lot unit cost × qty (2 decimals; 0 for customer-owned stock); null without fin.costing.view. */
  value: string | null;
  customerOwned: boolean;
  movementId: string | null;
}

export interface StockAdjustmentDto {
  id: string;
  docNo: string;
  adjustmentDate: string;
  reasonCode: StockAdjustmentReason;
  notes: string | null;
  cycleCountId: string | null;
  cycleCountDocNo: string | null;
  /** Absolute PKR value measured for the approval at submit; null in DRAFT or without fin.costing.view. */
  valuePkr: string | null;
  status: StockAdjustmentStatus;
  approvalId: string | null;
  createdByName: string;
  createdAt: string;
  submittedByName: string | null;
  postedByName: string | null;
  postedAt: string | null;
  journalDocNo: string | null;
  lines: StockAdjustmentLineDto[];
}

/** Lots with stock matching a lot number (or part of it), per location: for the adjustment form. */
export interface LotStockLookupDto {
  lotId: string;
  lotNo: string;
  itemCode: string;
  itemName: string;
  uomCode: string;
  status: string;
  locationId: string;
  locationCode: string;
  qty: string;
}

export const CreateCycleCountRequest = z
  .object({
    locationId: id.optional(),
    abcClass: z.enum(AbcClass).optional(),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();
export type CreateCycleCountRequest = z.infer<typeof CreateCycleCountRequest>;

export const EnterCountsRequest = z
  .object({ lines: z.array(z.object({ lineId: id, countedQty: countQty }).strict()).min(1).max(2000) })
  .strict();
export type EnterCountsRequest = z.infer<typeof EnterCountsRequest>;

export const ReasonRequest = z.object({ reason: z.string().trim().min(3).max(500) }).strict();

export interface CycleCountLineDto {
  id: string;
  lineNo: number;
  lotId: string;
  lotNo: string;
  /** The lot's status now (owner 2026-12-04: every status is counted; counting never changes it). */
  lotStatus: LotStatus | null;
  itemCode: string;
  itemName: string;
  uomCode: string;
  locationId: string;
  locationCode: string;
  abcClass: AbcClass;
  /** Book quantity when the sheet was made: hidden (null) from counters while the sheet is OPEN (blind count). */
  sheetQty: string | null;
  countedQty: string | null;
  /** Book quantity when the count was submitted. */
  systemQty: string | null;
  /** counted − system, once submitted. */
  variance: string | null;
}

export interface CycleCountDto {
  id: string;
  docNo: string;
  locationId: string | null;
  locationCode: string | null;
  abcClass: AbcClass | null;
  notes: string | null;
  status: CycleCountStatus;
  countedByName: string | null;
  countedAt: string | null;
  adjustmentId: string | null;
  adjustmentDocNo: string | null;
  createdByName: string;
  createdAt: string;
  lineCount: number;
  varianceLines: number;
  lines: CycleCountLineDto[];
}
