// Drizzle description of the `prod` schema. Source of truth: src/db/migrations/0052_production_orders.sql, 0053, 0054, 0055.
import { boolean, date, integer, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { AssayBasis, BatchStatus, MaterialIssueKind, MaterialIssueStatus, MaterialSupplier } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const prod = pgSchema('prod');

export const productionOrders = prod.table('production_orders', {
  id: identityId(),
  companyId: companyId(),
  batchNo: text('batch_no').notNull(),
  productId: bigintString('product_id').notNull(),
  formulaId: bigintString('formula_id').notNull(),
  batchSize: numeric('batch_size', { precision: 18, scale: 4 }).notNull(),
  batchUomId: bigintString('batch_uom_id').notNull(),
  plannedDate: date('planned_date', { mode: 'string' }).notNull(),
  customerId: bigintString('customer_id'),
  salesOrderLineId: bigintString('sales_order_line_id'),
  notes: text('notes'),
  releasedBy: bigintString('released_by'),
  releasedAt: tstz('released_at'),
  status: text('status').$type<BatchStatus>().notNull(),
  ...auditColumns(),
});

export const productionOrderMaterials = prod.table('production_order_materials', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  lineNo: integer('line_no').notNull(),
  formulaLineId: bigintString('formula_line_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  uomId: bigintString('uom_id').notNull(),
  theoreticalQty: numeric('theoretical_qty', { precision: 18, scale: 4 }).notNull(),
  isApi: boolean('is_api').notNull(),
  isFiller: boolean('is_filler').notNull(),
  assayBasis: text('assay_basis').$type<AssayBasis>(),
  suppliedBy: text('supplied_by').$type<MaterialSupplier>(),
  adjustedQty: numeric('adjusted_qty', { precision: 18, scale: 4 }),
  ...auditColumns(),
});

export const productionOrderLots = prod.table('production_order_lots', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  materialId: bigintString('material_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  plannedQty: numeric('planned_qty', { precision: 18, scale: 4 }).notNull(),
  potencyPct: numeric('potency_pct', { precision: 9, scale: 4 }),
  issuedQty: numeric('issued_qty', { precision: 18, scale: 4 }).notNull().default('0'),
  ...auditColumns(),
});

export const materialIssues = prod.table('material_issues', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  orderLotId: bigintString('order_lot_id').notNull(),
  kind: text('kind').$type<MaterialIssueKind>().notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  locationId: bigintString('location_id').notNull(),
  movementId: bigintString('movement_id').notNull(),
  doerEsignId: bigintString('doer_esign_id'),
  reason: text('reason'),
  verifiedBy: bigintString('verified_by'),
  verifiedAt: tstz('verified_at'),
  verifyEsignId: bigintString('verify_esign_id'),
  status: text('status').$type<MaterialIssueStatus>().notNull(),
  ...auditColumns(),
});
