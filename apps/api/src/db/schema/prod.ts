// Drizzle description of the `prod` schema. Source of truth: src/db/migrations/0052_production_orders.sql, 0053, 0054, 0055, 0056, 0057, 0059.
import { sql } from 'drizzle-orm';
import { boolean, date, integer, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { AssayBasis, BatchRecordStatus, BatchStageStatus, BatchStatus, LineClearanceStatus, MaterialIssueKind, MaterialIssueStatus, MaterialSupplier, ProductionOutputStatus } from '@albert/shared';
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
  plannedAssayPct: numeric('planned_assay_pct', { precision: 9, scale: 4 }),
  plannedWaterPct: numeric('planned_water_pct', { precision: 9, scale: 4 }),
  issuedQty: numeric('issued_qty', { precision: 18, scale: 4 }).notNull().default('0'),
  /** 0075: an extra issue beyond the plan, authorised by the Production Manager (e-signature + reason). */
  isExtra: boolean('is_extra').notNull().default(false),
  extraReason: text('extra_reason'),
  extraEsignId: bigintString('extra_esign_id'),
  /** 0077: the OPEN deviation of the batch an extra issue above prod.extra_issue.deviation_pct names. */
  extraDeviationId: bigintString('extra_deviation_id'),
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

// 0056: stages copied from the formula's routing at release, signed in order with line, hours and IPC notes.
export const batchStages = prod.table('batch_stages', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  formulaStageId: bigintString('formula_stage_id').notNull(),
  stageNo: integer('stage_no').notNull(),
  name: text('name').notNull(),
  lineClearanceRequired: boolean('line_clearance_required').notNull(),
  ipcRequired: boolean('ipc_required').notNull(),
  status: text('status').$type<BatchStageStatus>().notNull(),
  productionLineId: bigintString('production_line_id'),
  machineHours: numeric('machine_hours', { precision: 18, scale: 4 }),
  labourHours: numeric('labour_hours', { precision: 18, scale: 4 }),
  ipcNotes: text('ipc_notes'),
  ipcDeviationId: bigintString('ipc_deviation_id'),
  signedBy: bigintString('signed_by'),
  signedAt: tstz('signed_at'),
  signEsignId: bigintString('sign_esign_id'),
  ...auditColumns(),
});

// 0098: printed packaging reconciliation of a batch (append-only; the newest row per item counts).
export const packagingReconciliations = prod.table('packaging_reconciliations', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  issuedQty: numeric('issued_qty', { precision: 18, scale: 4 }).notNull(),
  returnedQty: numeric('returned_qty', { precision: 18, scale: 4 }).notNull(),
  usedQty: numeric('used_qty', { precision: 18, scale: 4 }).notNull(),
  destroyedQty: numeric('destroyed_qty', { precision: 18, scale: 4 }).notNull(),
  differenceQty: numeric('difference_qty', { precision: 18, scale: 4 }).notNull(),
  tolerancePct: numeric('tolerance_pct', { precision: 9, scale: 4 }).notNull(),
  withinTolerance: boolean('within_tolerance').notNull(),
  deviationId: bigintString('deviation_id'),
  notes: text('notes'),
  esignId: bigintString('esign_id').notNull(),
  ...auditColumns(),
});

// 0092: IPC results entered at stage sign-off (append-only, limits copied from the check).
export const ipcResults = prod.table('ipc_results', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  batchStageId: bigintString('batch_stage_id').notNull(),
  ipcCheckId: bigintString('ipc_check_id').notNull(),
  name: text('name').notNull(),
  unit: text('unit'),
  lowerLimit: numeric('lower_limit', { precision: 18, scale: 4 }),
  upperLimit: numeric('upper_limit', { precision: 18, scale: 4 }),
  resultValue: numeric('result_value', { precision: 18, scale: 4 }).notNull(),
  withinLimits: boolean('within_limits').notNull(),
  ...auditColumns(),
});

// 0056: line clearance before a stage (Production clears, IPQA checks).
export const lineClearances = prod.table('line_clearances', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  batchStageId: bigintString('batch_stage_id').notNull(),
  productionLineId: bigintString('production_line_id').notNull(),
  notes: text('notes'),
  doerEsignId: bigintString('doer_esign_id').notNull(),
  status: text('status').$type<LineClearanceStatus>().notNull(),
  checkedBy: bigintString('checked_by'),
  checkedAt: tstz('checked_at'),
  checkEsignId: bigintString('check_esign_id'),
  rejectReason: text('reject_reason'),
  ...auditColumns(),
});

// 0057: output / yield (doer signs, a different user verifies: FG lot + FG_OUTPUT).
export const productionOutputs = prod.table('production_outputs', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  locationId: bigintString('location_id').notNull(),
  mfgDate: date('mfg_date', { mode: 'string' }).notNull(),
  expiryDate: date('expiry_date', { mode: 'string' }).notNull(),
  theoreticalQty: numeric('theoretical_qty', { precision: 18, scale: 4 }).notNull(),
  yieldPct: numeric('yield_pct', { precision: 9, scale: 4 }).notNull(),
  yieldMinPct: numeric('yield_min_pct', { precision: 9, scale: 4 }).notNull(),
  yieldMaxPct: numeric('yield_max_pct', { precision: 9, scale: 4 }).notNull(),
  yieldInRange: boolean('yield_in_range').notNull(),
  notes: text('notes'),
  doerEsignId: bigintString('doer_esign_id').notNull(),
  status: text('status').$type<ProductionOutputStatus>().notNull(),
  checkedBy: bigintString('checked_by'),
  checkedAt: tstz('checked_at'),
  checkEsignId: bigintString('check_esign_id'),
  rejectReason: text('reject_reason'),
  lotId: bigintString('lot_id'),
  movementId: bigintString('movement_id'),
  ...auditColumns(),
});

// ---- 0059_batch_close.sql: the batch close (Production Manager's approval of BATCH_CLOSE) and its stage costs

export const batchCloses = prod.table('batch_closes', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  approvalId: bigintString('approval_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  closeDate: date('close_date', { mode: 'string' }).notNull(),
  isToll: boolean('is_toll').notNull(),
  materialsCost: numeric('materials_cost', { precision: 18, scale: 2 }).notNull(),
  machineCost: numeric('machine_cost', { precision: 18, scale: 2 }).notNull(),
  labourCost: numeric('labour_cost', { precision: 18, scale: 2 }).notNull(),
  overheadCost: numeric('overhead_cost', { precision: 18, scale: 2 }).notNull(),
  conversionCost: numeric('conversion_cost', { precision: 18, scale: 2 }).notNull(),
  batchCost: numeric('batch_cost', { precision: 18, scale: 2 }).notNull(),
  outputValue: numeric('output_value', { precision: 18, scale: 2 }).notNull(),
  fgAdjustment: numeric('fg_adjustment', { precision: 18, scale: 2 }).notNull(),
  varianceValue: numeric('variance_value', { precision: 18, scale: 2 }).notNull(),
  tollCost: numeric('toll_cost', { precision: 18, scale: 2 }).notNull(),
  conversionEntryId: bigintString('conversion_entry_id'),
  adjustmentMovementId: bigintString('adjustment_movement_id'),
  closingEntryId: bigintString('closing_entry_id'),
  ...auditColumns(),
});

export const batchCloseResources = prod.table('batch_close_resources', {
  id: identityId(),
  companyId: companyId(),
  closeId: bigintString('close_id').notNull(),
  batchStageId: bigintString('batch_stage_id').notNull(),
  productionLineId: bigintString('production_line_id').notNull(),
  costRateId: bigintString('cost_rate_id').notNull(),
  machineHours: numeric('machine_hours', { precision: 18, scale: 4 }).notNull(),
  labourHours: numeric('labour_hours', { precision: 18, scale: 4 }).notNull(),
  machineRate: numeric('machine_rate', { precision: 18, scale: 6 }).notNull(),
  labourRate: numeric('labour_rate', { precision: 18, scale: 6 }).notNull(),
  overheadPct: numeric('overhead_pct', { precision: 9, scale: 4 }).notNull(),
  machineCost: numeric('machine_cost', { precision: 18, scale: 2 }).notNull(),
  labourCost: numeric('labour_cost', { precision: 18, scale: 2 }).notNull(),
  overheadCost: numeric('overhead_cost', { precision: 18, scale: 2 }).notNull(),
  ...auditColumns(),
});

// 0060: generated batch manufacturing record versions.
export const batchRecords = prod.table('batch_records', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  version: integer('version').notNull(),
  fileName: text('file_name').notNull(),
  sha256: text('sha256').notNull(),
  status: text('status').$type<BatchRecordStatus>().notNull(),
  reason: text('reason'),
  txId: bigintString('tx_id').notNull().default(sql`txid_current()`),
  ...auditColumns(),
});

// ---- 0107_mrp_planning.sql (owner 2026-12-05, PLN-01/03/04): forecasts and read-only plan snapshots.

export const demandForecasts = prod.table('demand_forecasts', {
  id: identityId(),
  companyId: companyId(),
  productId: bigintString('product_id').notNull(),
  month: date('month', { mode: 'string' }).notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  notes: text('notes'),
  ...auditColumns(),
});

export const mrpPlans = prod.table('mrp_plans', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  planDate: date('plan_date', { mode: 'string' }).notNull(),
  horizonFrom: date('horizon_from', { mode: 'string' }).notNull(),
  horizonTo: date('horizon_to', { mode: 'string' }).notNull(),
  leadDays: integer('lead_days').notNull(),
  notes: text('notes'),
  prId: bigintString('pr_id'),
  ...auditColumns(),
});

export const mrpPlanProducts = prod.table('mrp_plan_products', {
  id: identityId(),
  companyId: companyId(),
  planId: bigintString('plan_id').notNull(),
  productId: bigintString('product_id').notNull(),
  formulaId: bigintString('formula_id'),
  orderDemand: numeric('order_demand', { precision: 18, scale: 4 }).notNull(),
  forecastDemand: numeric('forecast_demand', { precision: 18, scale: 4 }).notNull(),
  demand: numeric('demand', { precision: 18, scale: 4 }).notNull(),
  releasedStock: numeric('released_stock', { precision: 18, scale: 4 }).notNull(),
  pendingStock: numeric('pending_stock', { precision: 18, scale: 4 }).notNull(),
  openBatches: numeric('open_batches', { precision: 18, scale: 4 }).notNull(),
  netRequirement: numeric('net_requirement', { precision: 18, scale: 4 }).notNull(),
  batchOutput: numeric('batch_output', { precision: 18, scale: 4 }),
  plannedBatches: integer('planned_batches').notNull(),
  neededBy: date('needed_by', { mode: 'string' }),
  plannedDate: date('planned_date', { mode: 'string' }),
  problem: text('problem'),
  ...auditColumns(),
});

export const mrpPlanMaterials = prod.table('mrp_plan_materials', {
  id: identityId(),
  companyId: companyId(),
  planId: bigintString('plan_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  supplierCustomerId: bigintString('supplier_customer_id'),
  grossQty: numeric('gross_qty', { precision: 18, scale: 4 }).notNull(),
  approvedQty: numeric('approved_qty', { precision: 18, scale: 4 }).notNull(),
  quarantineQty: numeric('quarantine_qty', { precision: 18, scale: 4 }).notNull(),
  openPoQty: numeric('open_po_qty', { precision: 18, scale: 4 }).notNull(),
  openPrQty: numeric('open_pr_qty', { precision: 18, scale: 4 }).notNull(),
  customerStockQty: numeric('customer_stock_qty', { precision: 18, scale: 4 }).notNull(),
  shortfallQty: numeric('shortfall_qty', { precision: 18, scale: 4 }).notNull(),
  neededBy: date('needed_by', { mode: 'string' }),
  ...auditColumns(),
});

export const mrpPlanOrders = prod.table('mrp_plan_orders', {
  id: identityId(),
  companyId: companyId(),
  planProductId: bigintString('plan_product_id').notNull(),
  productionOrderId: bigintString('production_order_id').notNull(),
  ...auditColumns(),
});
