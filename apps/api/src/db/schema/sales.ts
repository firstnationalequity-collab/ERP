// Drizzle description of the `sales` schema. Source of truth: src/db/migrations/0047_sales_quotations.sql, 0048, 0049_sales_orders.sql, 0050_credit_release_exposure.sql.
import { sql } from 'drizzle-orm';
import { boolean, date, integer, jsonb, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { CostGap, CostSource, DeliveryStatus, EnquiryStatus, PriceSource, QuotationStatus, SalesOrderStatus } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const sales = pgSchema('sales');

export const enquiries = sales.table('enquiries', {
  id: identityId(), companyId: companyId(), docNo: text('doc_no').notNull(),
  customerId: bigintString('customer_id').notNull(), itemId: bigintString('item_id').notNull(), uomId: bigintString('uom_id').notNull(),
  strength: text('strength').notNull(), pack: text('pack').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  status: text('status').$type<EnquiryStatus>().notNull(), quotationId: bigintString('quotation_id'),
  ...auditColumns(),
});

export const quotations = sales.table('quotations', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  version: integer('version').notNull().default(1),
  supersedesId: bigintString('supersedes_id'),
  customerId: bigintString('customer_id').notNull(),
  quotationDate: date('quotation_date', { mode: 'string' }).notNull(),
  validUntil: date('valid_until', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  notes: text('notes'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 2 }).notNull().default('0'),
  maxDiscountPercent: numeric('max_discount_percent', { precision: 9, scale: 4 }).notNull().default('0'),
  revisionReason: text('revision_reason'),
  submittedBy: bigintString('submitted_by'),
  submittedAt: tstz('submitted_at'),
  status: text('status').$type<QuotationStatus>().notNull(),
  ...auditColumns(),
});

export const quotationLines = sales.table('quotation_lines', {
  id: identityId(),
  companyId: companyId(),
  quotationId: bigintString('quotation_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: bigintString('item_id').notNull(),
  uomId: bigintString('uom_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  rmCost: numeric('rm_cost', { precision: 18, scale: 2 }).notNull(),
  pmCost: numeric('pm_cost', { precision: 18, scale: 2 }).notNull(),
  conversionCost: numeric('conversion_cost', { precision: 18, scale: 2 }).notNull(),
  overheadCost: numeric('overhead_cost', { precision: 18, scale: 2 }).notNull(),
  margin: numeric('margin', { precision: 18, scale: 2 }).notNull(),
  sheetPrice: numeric('sheet_price', { precision: 18, scale: 6 }).notNull(),
  priceListId: bigintString('price_list_id'),
  listPrice: numeric('list_price', { precision: 18, scale: 6 }),
  referencePrice: numeric('reference_price', { precision: 18, scale: 6 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }).notNull(),
  /** Toll (contract) products only: the quoted price per 1,000 units; unit_price = this ÷ 1000 (owner 03-12, 0070). */
  pricePer1000: numeric('price_per_1000', { precision: 18, scale: 6 }),
  discountPercent: numeric('discount_percent', { precision: 9, scale: 4 }).notNull(),
  lineAmount: numeric('line_amount', { precision: 18, scale: 2 }).notNull(),
  rmCostSource: text('rm_cost_source').$type<CostSource>().notNull().default('MANUAL'),
  rmFormulaCost: numeric('rm_formula_cost', { precision: 18, scale: 2 }),
  pmCostSource: text('pm_cost_source').$type<CostSource>().notNull().default('MANUAL'),
  pmFormulaCost: numeric('pm_formula_cost', { precision: 18, scale: 2 }),
  formulaId: bigintString('formula_id'),
  costGaps: jsonb('cost_gaps').$type<CostGap[]>().notNull().default([]),
  belowCost: boolean('below_cost').generatedAlwaysAs(sql`unit_price * 1000 < rm_cost + pm_cost + conversion_cost + overhead_cost`),
  notes: text('notes'),
  ...auditColumns(),
});

export const salesOrders = sales.table('sales_orders', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  customerId: bigintString('customer_id').notNull(),
  quotationId: bigintString('quotation_id'),
  orderDate: date('order_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull().default('1'),
  rateDate: date('rate_date', { mode: 'string' }),
  customerPoRef: text('customer_po_ref'),
  requestedDeliveryDate: date('requested_delivery_date', { mode: 'string' }),
  notes: text('notes'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 2 }).notNull().default('0'),
  invoicedAmount: numeric('invoiced_amount', { precision: 18, scale: 2 }).notNull().default('0'),
  paidAmount: numeric('paid_amount', { precision: 18, scale: 2 }).notNull().default('0'),
  confirmedBy: bigintString('confirmed_by'),
  confirmedAt: tstz('confirmed_at'),
  status: text('status').$type<SalesOrderStatus>().notNull(),
  ...auditColumns(),
});

export const salesOrderLines = sales.table('sales_order_lines', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: bigintString('item_id').notNull(),
  uomId: bigintString('uom_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }).notNull(),
  priceSource: text('price_source').$type<PriceSource>().notNull(),
  quotationLineId: bigintString('quotation_line_id'),
  priceListId: bigintString('price_list_id'),
  lineAmount: numeric('line_amount', { precision: 18, scale: 2 }).notNull(),
  dispatchedQty: numeric('dispatched_qty', { precision: 18, scale: 4 }).notNull().default('0'),
  notes: text('notes'),
  ...auditColumns(),
});

export const creditChecks = sales.table('credit_checks', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  checkedOn: date('checked_on', { mode: 'string' }).notNull(),
  creditLimit: numeric('credit_limit', { precision: 18, scale: 2 }).notNull(),
  openAr: numeric('open_ar', { precision: 18, scale: 2 }).notNull(),
  unbilledOrders: numeric('unbilled_orders', { precision: 18, scale: 2 }).notNull(),
  orderAmount: numeric('order_amount', { precision: 18, scale: 2 }).notNull(),
  exposure: numeric('exposure', { precision: 18, scale: 2 }).notNull(),
  excess: numeric('excess', { precision: 18, scale: 2 }).notNull(),
  result: text('result').$type<'PASS' | 'HOLD'>().notNull(),
  kind: text('kind').$type<'CONFIRM' | 'RELEASE'>().notNull(),
  otherHeldAmount: numeric('other_held_amount', { precision: 18, scale: 2 }),
  exposureAllReleased: numeric('exposure_all_released', { precision: 18, scale: 2 }),
  ...auditColumns(),
});

export const deliveryOrders = sales.table('delivery_orders', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  orderId: bigintString('order_id').notNull(),
  status: text('status').$type<DeliveryStatus>().notNull(),
  pickedBy: bigintString('picked_by'),
  pickedAt: tstz('picked_at'),
  dispatchedBy: bigintString('dispatched_by'),
  dispatchEsignId: bigintString('dispatch_esign_id'),
  dispatchedAt: tstz('dispatched_at'),
  fileName: text('file_name'),
  sha256: text('checksum'),
  ...auditColumns(),
});

export const deliveryLines = sales.table('delivery_lines', {
  id: identityId(),
  companyId: companyId(),
  deliveryId: bigintString('delivery_id').notNull(),
  orderLineId: bigintString('order_line_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  baseQty: numeric('base_qty', { precision: 18, scale: 4 }).notNull(),
  ownerCustomerId: bigintString('owner_customer_id'),
  ...auditColumns(),
});

export const dispatchEvidence = sales.table('dispatch_evidence', {
  id: identityId(), companyId: companyId(), deliveryId: bigintString('delivery_id').notNull(),
  vehicle: text('vehicle'), driver: text('driver'), transporter: text('transporter'), ...auditColumns(),
});

export const deliveryPicks = sales.table('delivery_picks', {
  id: identityId(),
  companyId: companyId(),
  lineId: bigintString('line_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  locationId: bigintString('location_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  overrideReason: text('override_reason'),
  ...auditColumns(),
});

export const returnReceipts = sales.table('return_receipts', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  pickId: bigintString('pick_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  movementId: bigintString('movement_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  reason: text('reason').notNull(),
  ...auditColumns(),
});
