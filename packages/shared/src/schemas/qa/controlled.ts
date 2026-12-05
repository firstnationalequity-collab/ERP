// Controlled substances (API-06, owner 2026-12-05; 0109): annual quotas per controlled item (QA Manager), the register
// of receipts, issues and balance per lot (from the stock ledger) and the quota report. POs and GRNs over the remaining
// quota are refused (CONTROLLED_QUOTA_EXCEEDED; no quota for the year: CONTROLLED_QUOTA_MISSING).
import { z } from 'zod';
import type { StockMovementType } from '../../enums';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const year = z.coerce.number().int().min(2000).max(2100);
/** Quantity NUMERIC(18,4) in the item's base UoM, above zero. */
const quantity = z.string().trim().regex(/^\d{1,14}(\.\d{1,4})?$/, 'Quantity: up to 4 decimals').refine((v) => /[1-9]/.test(v), 'Quantity must be above zero');

export const CreateControlledQuotaRequest = z.object({
  itemId: id,
  quotaYear: year,
  quotaQty: quantity,
  /** The authority's quota letter / permit number. */
  authorityRef: z.string().trim().min(1).max(200),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
}).strict();
export type CreateControlledQuotaRequest = z.infer<typeof CreateControlledQuotaRequest>;

export const UpdateControlledQuotaRequest = z.object({
  quotaQty: quantity,
  authorityRef: z.string().trim().min(1).max(200),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
}).strict();
export type UpdateControlledQuotaRequest = z.infer<typeof UpdateControlledQuotaRequest>;

export const ControlledQuotaQuery = z.object({ year: year.optional(), itemId: id.optional() }).strict();
export type ControlledQuotaQuery = z.infer<typeof ControlledQuotaQuery>;

export const ControlledRegisterQuery = z.object({ itemId: id, from: isoDate, to: isoDate }).strict()
  .refine((v) => v.from <= v.to, { message: 'From must be on or before To', path: ['to'] });
export type ControlledRegisterQuery = z.infer<typeof ControlledRegisterQuery>;

export interface ControlledItemDto {
  id: string;
  code: string;
  name: string;
  type: string;
  uom: string;
}

export interface ControlledQuotaDto {
  id: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  uom: string;
  quotaYear: number;
  quotaQty: string;
  authorityRef: string;
  notes: string | null;
  updatedBy: string;
  updatedAt: string;
}

/** Quota position of one item in one year: remaining = quota − received − open orders. */
export interface ControlledQuotaReportRow {
  itemId: string;
  itemCode: string;
  itemName: string;
  uom: string;
  quotaYear: number;
  /** null: no quota for the year (purchases refused). */
  quotaQty: string | null;
  authorityRef: string | null;
  received: string;
  openOrders: string;
  remaining: string | null;
  usedPct: string | null;
}

export interface ControlledRegisterEntry {
  movementId: string;
  date: string;
  movementType: StockMovementType;
  refDocType: string;
  refDocId: string;
  /** + received into stock, − issued / out. Transfers between locations are left out (they do not change the lot). */
  qty: string;
  balance: string;
  postedBy: string;
}

export interface ControlledRegisterLot {
  lotId: string;
  lotNo: string;
  status: string;
  owner: 'COMPANY' | 'CUSTOMER';
  opening: string;
  receipts: string;
  issues: string;
  closing: string;
  entries: ControlledRegisterEntry[];
}

export interface ControlledRegisterDto {
  item: ControlledItemDto;
  from: string;
  to: string;
  opening: string;
  receipts: string;
  issues: string;
  closing: string;
  lots: ControlledRegisterLot[];
}
