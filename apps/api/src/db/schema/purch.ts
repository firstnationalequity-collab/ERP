// Drizzle description of the `purch` schema. Source of truth: src/db/migrations/0023_procurement_pr_po.sql, 0025, 0027 (GRN), 0029 (landed cost), 0030 (landed-cost currency, corrections, reversal), 0031 (vendor invoices, payments; PKR-only charge types), 0032 (reversals, WHT base, debit notes).
import { boolean, date, integer, jsonb, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { LcPostingKind, LcPostingStatus, LcStatus, RfqStatus, DebitNoteReason, DebitNoteStatus, WhtBase, VendorInvoiceStatus, VendorInvoiceType, VendorPaymentStatus, GrnStatus, LandedCostBasis, LandedCostStatus, LandedCostTaxRole, Incoterm, PurchaseOrderStatus, PurchaseOrderType, PurchaseRequisitionStatus } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const purch = pgSchema('purch');

export const rfqs = purch.table('rfqs', {
  id: identityId(), companyId: companyId(), docNo: text('doc_no').notNull(),
  prId: bigintString('pr_id').notNull(), requestDate: date('request_date', { mode: 'string' }).notNull(),
  status: text('status').$type<RfqStatus>().notNull(), waiverReason: text('waiver_reason'),
  selectedOfferId: bigintString('selected_offer_id'), poId: bigintString('po_id'), ...auditColumns(),
});
export const rfqLines = purch.table('rfq_lines', {
  id: identityId(), companyId: companyId(), rfqId: bigintString('rfq_id').notNull(),
  prLineId: bigintString('pr_line_id').notNull(), qty: numeric('qty', { precision: 18, scale: 4 }).notNull(), ...auditColumns(),
});
export const rfqOffers = purch.table('rfq_offers', {
  id: identityId(), companyId: companyId(), rfqId: bigintString('rfq_id').notNull(), vendorId: bigintString('vendor_id').notNull(),
  quoteNo: text('quote_no'), quoteDate: date('quote_date', { mode: 'string' }), currency: text('currency'),
  deliveryDate: date('delivery_date', { mode: 'string' }), prices: jsonb('prices').$type<Record<string, string>>(), ...auditColumns(),
});

export const importRecords = purch.table('import_records', {
  id: identityId(), companyId: companyId(), docNo: text('doc_no').notNull(), poId: bigintString('po_id').notNull(),
  proformaNo: text('proforma_no').notNull(), proformaDate: date('proforma_date', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  billOfLading: text('bill_of_lading'), vessel: text('vessel'), etd: date('etd', { mode: 'string' }), eta: date('eta', { mode: 'string' }),
  arrivedOn: date('arrived_on', { mode: 'string' }), gdNo: text('gd_no'), filedOn: date('filed_on', { mode: 'string' }),
  customsAgent: text('customs_agent'), clearedOn: date('cleared_on', { mode: 'string' }),
  status: text('status').$type<import('@albert/shared').ImportStatus>().notNull(), ...auditColumns(),
});

export const inwardGatePasses = purch.table('inward_gate_passes', {
  id: identityId(), companyId: companyId(), docNo: text('doc_no').notNull(), poId: bigintString('po_id').notNull(),
  vendorId: bigintString('vendor_id').notNull(), vehicle: text('vehicle').notNull(), driver: text('driver').notNull(),
  challanNo: text('challan_no').notNull(), packages: integer('packages').notNull(), timeIn: tstz('time_in').notNull(),
  ...auditColumns(),
});

export const purchaseRequisitions = purch.table('purchase_requisitions', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  prDate: date('pr_date', { mode: 'string' }).notNull(),
  requiredBy: date('required_by', { mode: 'string' }),
  department: text('department'),
  notes: text('notes'),
  status: text('status').$type<PurchaseRequisitionStatus>().notNull(),
  overBudget: boolean('over_budget'),
  ...auditColumns(),
});

export const prLines = purch.table('pr_lines', {
  id: identityId(),
  companyId: companyId(),
  prId: bigintString('pr_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: bigintString('item_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  approvedStockQty: numeric('approved_stock_qty', { precision: 18, scale: 4 }),
  openPoQty: numeric('open_po_qty', { precision: 18, scale: 4 }),
  estUnitCost: numeric('est_unit_cost', { precision: 18, scale: 6 }),
  /** Set by the database from the item category's inventory account (0106); never written by the app. */
  budgetAccountId: bigintString('budget_account_id'),
  notes: text('notes'),
  ...auditColumns(),
});

export const prExcessAuthorizations = purch.table('pr_excess_authorizations', {
  id: identityId(), companyId: companyId(), prLineId: bigintString('pr_line_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(), esignId: bigintString('esign_id').notNull(),
  reason: text('reason').notNull(), ...auditColumns(),
});

export const purchaseOrders = purch.table('purchase_orders', {
  noPrReason: text('no_pr_reason'),
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  poDate: date('po_date', { mode: 'string' }).notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  poType: text('po_type').$type<PurchaseOrderType>().notNull(),
  currency: text('currency').notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }),
  exchangeRateDate: date('exchange_rate_date', { mode: 'string' }),
  incoterm: text('incoterm').$type<Incoterm>(),
  deliveryDate: date('delivery_date', { mode: 'string' }),
  notes: text('notes'),
  totalAmount: numeric('total_amount', { precision: 18, scale: 2 }).notNull().default('0'),
  submittedBy: bigintString('submitted_by'),
  submittedAt: tstz('submitted_at'),
  status: text('status').$type<PurchaseOrderStatus>().notNull(),
  ...auditColumns(),
});

export const poLines = purch.table('po_lines', {
  id: identityId(),
  companyId: companyId(),
  poId: bigintString('po_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: bigintString('item_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }).notNull(),
  lineAmount: numeric('line_amount', { precision: 18, scale: 2 }).notNull(),
  receivedQty: numeric('received_qty', { precision: 18, scale: 4 }).notNull().default('0'),
  prLineId: bigintString('pr_line_id'),
  releasedPrLineId: bigintString('released_pr_line_id'),
  notes: text('notes'),
  ...auditColumns(),
});

export const grns = purch.table('grns', {
  igpId: bigintString('igp_id'),
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  grnDate: date('grn_date', { mode: 'string' }).notNull(),
  poId: bigintString('po_id').notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  currency: text('currency').notNull(),
  locationId: bigintString('location_id').notNull(),
  deliveryNoteNo: text('delivery_note_no'),
  notes: text('notes'),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }),
  exchangeRateDate: date('exchange_rate_date', { mode: 'string' }),
  status: text('status').$type<GrnStatus>().notNull(),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  ...auditColumns(),
});

export const grnLines = purch.table('grn_lines', {
  id: identityId(),
  companyId: companyId(),
  grnId: bigintString('grn_id').notNull(),
  lineNo: integer('line_no').notNull(),
  poLineId: bigintString('po_line_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  containers: integer('containers').notNull().default(1),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }).notNull(),
  unitCost: numeric('unit_cost', { precision: 18, scale: 6 }),
  approvedSourceId: bigintString('approved_source_id'),
  manufacturer: text('manufacturer'),
  manufacturingSite: text('manufacturing_site'),
  mfrBatchNo: text('mfr_batch_no'),
  mfgDate: date('mfg_date', { mode: 'string' }),
  expiryDate: date('expiry_date', { mode: 'string' }),
  retestDate: date('retest_date', { mode: 'string' }),
  lotId: bigintString('lot_id'),
  notes: text('notes'),
  ...auditColumns(),
});

export const landedCostTypes = purch.table('landed_cost_types', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  capitalise: boolean('capitalise').notNull(),
  taxRole: text('tax_role').$type<LandedCostTaxRole>(),
  isDuty: boolean('is_duty').notNull().default(false),
  defaultBasis: text('default_basis').$type<LandedCostBasis>(),
  pkrOnly: boolean('pkr_only').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const landedCosts = purch.table('landed_costs', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  grnId: bigintString('grn_id').notNull(),
  chargeTypeId: bigintString('charge_type_id').notNull(),
  chargeDate: date('charge_date', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(), // PKR
  currency: text('currency').notNull(),
  foreignAmount: numeric('foreign_amount', { precision: 18, scale: 2 }).notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull(),
  exchangeRateDate: date('exchange_rate_date', { mode: 'string' }).notNull(),
  correctionOf: bigintString('correction_of'),
  correctionReason: text('correction_reason'),
  /** 0090: the letter of credit the charge was paid under. */
  lcId: bigintString('lc_id'),
  basis: text('basis').$type<LandedCostBasis>(),
  vendorId: bigintString('vendor_id'),
  reference: text('reference'),
  notes: text('notes'),
  withGrn: boolean('with_grn').notNull(),
  status: text('status').$type<LandedCostStatus>().notNull(),
  postingDate: date('posting_date', { mode: 'string' }),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  ...auditColumns(),
});

export const landedCostInputs = purch.table('landed_cost_inputs', {
  id: identityId(),
  companyId: companyId(),
  landedCostId: bigintString('landed_cost_id').notNull(),
  poLineId: bigintString('po_line_id').notNull(),
  gdAmount: numeric('gd_amount', { precision: 18, scale: 2 }),
  weightKg: numeric('weight_kg', { precision: 18, scale: 4 }),
  ...auditColumns(),
});

export const landedCostAllocations = purch.table('landed_cost_allocations', {
  id: identityId(),
  companyId: companyId(),
  landedCostId: bigintString('landed_cost_id').notNull(),
  grnLineId: bigintString('grn_line_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  heldQty: numeric('held_qty', { precision: 18, scale: 4 }).notNull(),
  heldAmount: numeric('held_amount', { precision: 18, scale: 2 }).notNull(),
  varianceAmount: numeric('variance_amount', { precision: 18, scale: 2 }).notNull(),
  movementId: bigintString('movement_id'),
  ...auditColumns(),
});

export const vendorInvoices = purch.table('vendor_invoices', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  invoiceType: text('invoice_type').$type<VendorInvoiceType>().notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  poId: bigintString('po_id'),
  vendorInvoiceNo: text('vendor_invoice_no').notNull(),
  invoiceDate: date('invoice_date', { mode: 'string' }).notNull(),
  dueDate: date('due_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull(),
  exchangeRateDate: date('exchange_rate_date', { mode: 'string' }).notNull(),
  goodsAmount: numeric('goods_amount', { precision: 18, scale: 2 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 18, scale: 2 }).notNull(),
  totalAmount: numeric('total_amount', { precision: 18, scale: 2 }).notNull(),
  totalPkr: numeric('total_pkr', { precision: 18, scale: 2 }).notNull(),
  notes: text('notes'),
  status: text('status').$type<VendorInvoiceStatus>().notNull(),
  exceptionAt: tstz('exception_at'),
  releasedBy: bigintString('released_by'),
  releasedAt: tstz('released_at'),
  releaseReason: text('release_reason'),
  postingDate: date('posting_date', { mode: 'string' }),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  reversedBy: bigintString('reversed_by'),
  reversedAt: tstz('reversed_at'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  reversalReason: text('reversal_reason'),
  origin: text('origin').$type<'NATIVE' | 'OPENING'>().notNull().default('NATIVE'),
  openingImportId: bigintString('opening_import_id'),
  legacyOriginalPkr: numeric('legacy_original_pkr', { precision: 18, scale: 2 }),
  ...auditColumns(),
});

export const vendorInvoiceLines = purch.table('vendor_invoice_lines', {
  id: identityId(),
  companyId: companyId(),
  invoiceId: bigintString('invoice_id').notNull(),
  lineNo: integer('line_no').notNull(),
  grnLineId: bigintString('grn_line_id'),
  landedCostId: bigintString('landed_cost_id'),
  qty: numeric('qty', { precision: 18, scale: 4 }),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  taxCodeId: bigintString('tax_code_id'),
  taxRate: numeric('tax_rate', { precision: 9, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 18, scale: 2 }).notNull(),
  poUnitPrice: numeric('po_unit_price', { precision: 18, scale: 6 }),
  priceDiffPct: numeric('price_diff_pct', { precision: 9, scale: 4 }),
  qtyOver: numeric('qty_over', { precision: 18, scale: 4 }),
  inTolerance: boolean('in_tolerance'),
  amountPkr: numeric('amount_pkr', { precision: 18, scale: 2 }),
  taxPkr: numeric('tax_pkr', { precision: 18, scale: 2 }),
  clearedPkr: numeric('cleared_pkr', { precision: 18, scale: 2 }),
  matchedQty: numeric('matched_qty', { precision: 18, scale: 4 }),
  priceVariancePkr: numeric('price_variance_pkr', { precision: 18, scale: 2 }),
  exchangeDiffPkr: numeric('exchange_diff_pkr', { precision: 18, scale: 2 }),
  ...auditColumns(),
});

export const vendorPayments = purch.table('vendor_payments', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  paymentDate: date('payment_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  foreignAmount: numeric('foreign_amount', { precision: 18, scale: 2 }).notNull(),
  pkrPaid: numeric('pkr_paid', { precision: 18, scale: 2 }).notNull(),
  whtTaxCodeId: bigintString('wht_tax_code_id'),
  whtRate: numeric('wht_rate', { precision: 9, scale: 4 }).notNull(),
  whtAmount: numeric('wht_amount', { precision: 18, scale: 2 }).notNull(),
  /** 0032: the code's base and the PKR the WHT is worked out on (NULL on payments drafted before 0032: gross PKR). */
  whtBase: text('wht_base').$type<WhtBase>(),
  whtBasePkr: numeric('wht_base_pkr', { precision: 18, scale: 2 }),
  netPaid: numeric('net_paid', { precision: 18, scale: 2 }).notNull(),
  payeeIsFiler: boolean('payee_is_filer'),
  /** 0090: paid through this LC's retirement (credits LC retirement clearing instead of the bank). */
  lcId: bigintString('lc_id'),
  payeeFilerCheckedOn: date('payee_filer_checked_on', { mode: 'string' }),
  carryingPkr: numeric('carrying_pkr', { precision: 18, scale: 2 }),
  exchangeDiffPkr: numeric('exchange_diff_pkr', { precision: 18, scale: 2 }),
  reference: text('reference'),
  notes: text('notes'),
  status: text('status').$type<VendorPaymentStatus>().notNull(),
  submittedBy: bigintString('submitted_by'),
  submittedAt: tstz('submitted_at'),
  postingDate: date('posting_date', { mode: 'string' }),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  filerWarningAckBy: bigintString('filer_warning_ack_by'),
  filerWarningAckAt: tstz('filer_warning_ack_at'),
  reversedBy: bigintString('reversed_by'),
  reversedAt: tstz('reversed_at'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  reversalReason: text('reversal_reason'),
  ...auditColumns(),
});

export const paymentAllocations = purch.table('payment_allocations', {
  id: identityId(),
  companyId: companyId(),
  paymentId: bigintString('payment_id').notNull(),
  invoiceId: bigintString('invoice_id').notNull(),
  foreignAmount: numeric('foreign_amount', { precision: 18, scale: 2 }).notNull(),
  carryingPkr: numeric('carrying_pkr', { precision: 18, scale: 2 }),
  ...auditColumns(),
});

// 0032 (owner 2026-11-26): debit notes against a POSTED GOODS vendor invoice.
export const debitNotes = purch.table('debit_notes', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  reason: text('reason').$type<DebitNoteReason>().notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  invoiceId: bigintString('invoice_id').notNull(),
  dnDate: date('dn_date', { mode: 'string' }).notNull(),
  currency: text('currency').notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull(),
  goodsAmount: numeric('goods_amount', { precision: 18, scale: 2 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 18, scale: 2 }).notNull(),
  totalAmount: numeric('total_amount', { precision: 18, scale: 2 }).notNull(),
  totalPkr: numeric('total_pkr', { precision: 18, scale: 2 }).notNull(),
  notes: text('notes'),
  status: text('status').$type<DebitNoteStatus>().notNull(),
  submittedBy: bigintString('submitted_by'),
  submittedAt: tstz('submitted_at'),
  postingDate: date('posting_date', { mode: 'string' }),
  postedBy: bigintString('posted_by'),
  postedAt: tstz('posted_at'),
  // 0033 (owner 2026-11-27): POSTED → REVERSED.
  reversedBy: bigintString('reversed_by'),
  reversedAt: tstz('reversed_at'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  reversalReason: text('reversal_reason'),
  ...auditColumns(),
});

export const debitNoteLines = purch.table('debit_note_lines', {
  id: identityId(),
  companyId: companyId(),
  debitNoteId: bigintString('debit_note_id').notNull(),
  lineNo: integer('line_no').notNull(),
  invoiceLineId: bigintString('invoice_line_id').notNull(),
  qty: numeric('qty', { precision: 18, scale: 4 }),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  taxCodeId: bigintString('tax_code_id'),
  taxRate: numeric('tax_rate', { precision: 9, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 18, scale: 2 }).notNull(),
  amountPkr: numeric('amount_pkr', { precision: 18, scale: 2 }).notNull(),
  taxPkr: numeric('tax_pkr', { precision: 18, scale: 2 }).notNull(),
  lotId: bigintString('lot_id'),
  movementId: bigintString('movement_id'),
  stockValuePkr: numeric('stock_value_pkr', { precision: 18, scale: 2 }),
  priceVariancePkr: numeric('price_variance_pkr', { precision: 18, scale: 2 }),
  ...auditColumns(),
});

// 0090 (owner 2026-12-04, PRC-05): letters of credit and their postings from the bank advice.
export const lettersOfCredit = purch.table('letters_of_credit', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  lcNo: text('lc_no').notNull(),
  bankName: text('bank_name').notNull(),
  vendorId: bigintString('vendor_id').notNull(),
  poId: bigintString('po_id'),
  currency: text('currency').notNull(),
  lcAmount: numeric('lc_amount', { precision: 18, scale: 2 }).notNull(),
  issueDate: date('issue_date', { mode: 'string' }).notNull(),
  expiryDate: date('expiry_date', { mode: 'string' }).notNull(),
  notes: text('notes'),
  status: text('status').$type<LcStatus>().notNull(),
  ...auditColumns(),
});

export const lcPostings = purch.table('lc_postings', {
  id: identityId(),
  companyId: companyId(),
  lcId: bigintString('lc_id').notNull(),
  kind: text('kind').$type<LcPostingKind>().notNull(),
  postingDate: date('posting_date', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  marginApplied: numeric('margin_applied', { precision: 18, scale: 2 }).notNull(),
  foreignAmount: numeric('foreign_amount', { precision: 18, scale: 2 }),
  reference: text('reference').notNull(),
  notes: text('notes'),
  journalId: bigintString('journal_id').notNull(),
  status: text('status').$type<LcPostingStatus>().notNull(),
  reversedBy: bigintString('reversed_by'),
  reversedAt: tstz('reversed_at'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  reversalReason: text('reversal_reason'),
  ...auditColumns(),
});
