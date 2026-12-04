// Drizzle description of the inventory module's documents in the `inv` schema (core enhancement 4).
// Source of truth: src/db/migrations/0078_stock_adjustments_cycle_counts.sql. Written by modules/inventory only;
// stock itself changes only through engines/inventory.
import { date, integer, numeric, text } from 'drizzle-orm/pg-core';
import type { AbcClass, CycleCountStatus, StockAdjustmentReason, StockAdjustmentStatus } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';
import { inv } from './inv';

export const cycleCounts = inv.table('cycle_counts', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  locationId: bigintString('location_id'),
  abcClass: text('abc_class').$type<AbcClass>(),
  notes: text('notes'),
  status: text('status').$type<CycleCountStatus>().notNull(),
  countedBy: bigintString('counted_by'),
  countedAt: tstz('counted_at'),
  ...auditColumns(),
});

export const cycleCountLines = inv.table('cycle_count_lines', {
  id: identityId(),
  companyId: companyId(),
  countId: bigintString('count_id').notNull(),
  lineNo: integer('line_no').notNull(),
  lotId: bigintString('lot_id').notNull(),
  locationId: bigintString('location_id').notNull(),
  abcClass: text('abc_class').$type<AbcClass>().notNull(),
  sheetQty: numeric('sheet_qty', { precision: 18, scale: 4 }).notNull(),
  countedQty: numeric('counted_qty', { precision: 18, scale: 4 }),
  systemQty: numeric('system_qty', { precision: 18, scale: 4 }),
  ...auditColumns(),
});

export const stockAdjustments = inv.table('stock_adjustments', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  adjustmentDate: date('adjustment_date', { mode: 'string' }).notNull(),
  reasonCode: text('reason_code').$type<StockAdjustmentReason>().notNull(),
  notes: text('notes'),
  cycleCountId: bigintString('cycle_count_id'),
  valuePkr: numeric('value_pkr', { precision: 18, scale: 2 }),
  status: text('status').$type<StockAdjustmentStatus>().notNull(),
  submittedBy: bigintString('submitted_by'),
  submittedAt: tstz('submitted_at'),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  ...auditColumns(),
});

export const stockAdjustmentLines = inv.table('stock_adjustment_lines', {
  id: identityId(),
  companyId: companyId(),
  adjustmentId: bigintString('adjustment_id').notNull(),
  lineNo: integer('line_no').notNull(),
  lotId: bigintString('lot_id').notNull(),
  locationId: bigintString('location_id').notNull(),
  direction: text('direction').$type<'IN' | 'OUT'>().notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  movementId: bigintString('movement_id'),
  ...auditColumns(),
});
