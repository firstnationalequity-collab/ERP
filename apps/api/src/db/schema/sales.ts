// Drizzle description of the `sales` schema. Source of truth: src/db/migrations/0047_sales_quotations.sql, 0048.
import { sql } from 'drizzle-orm';
import { boolean, date, integer, jsonb, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { CostGap, CostSource, QuotationStatus } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const sales = pgSchema('sales');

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
