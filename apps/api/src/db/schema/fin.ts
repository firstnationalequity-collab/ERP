// Drizzle description of the `fin` schema. Source of truth: src/db/migrations/0012_finance_masters.sql.
import { sql } from 'drizzle-orm';
import { boolean, date, integer, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type { AccountRole, AccountType, BankMatchStatus, BankReconciliationStatus, BankStatementLineStatus, DepreciationMethod, DepreciationRunStatus, FixedAssetStatus, PostingEvent, PostingStatus } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const fin = pgSchema('fin');

export const accounts = fin.table('accounts', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  type: text('type').$type<AccountType>().notNull(),
  parentId: bigintString('parent_id'),
  isControl: boolean('is_control').notNull().default(false),
  isPostable: boolean('is_postable').notNull().default(true),
  isPlaceholder: boolean('is_placeholder').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const costCenters = fin.table('cost_centers', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const postingRules = fin.table('posting_rules', {
  id: identityId(),
  companyId: companyId(),
  event: text('event').$type<PostingEvent>().notNull(),
  accountRole: text('account_role').$type<AccountRole>().notNull(),
  itemCategoryId: bigintString('item_category_id'),
  accountId: bigintString('account_id').notNull(),
  isPlaceholder: boolean('is_placeholder').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const journalEntries = fin.table('journal_entries', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  entryDate: date('entry_date', { mode: 'string' }).notNull(),
  /** Set by the guard trigger from entry_date; never sent by the application. */
  periodId: bigintString('period_id').notNull().default(sql`NULL`),
  sourceType: text('source_type').notNull(),
  sourceId: bigintString('source_id'),
  event: text('event').$type<PostingEvent>(),
  narration: text('narration').notNull(),
  status: text('status').$type<PostingStatus>().notNull(),
  postedAt: tstz('posted_at'),
  postedBy: bigintString('posted_by'),
  reversalOf: bigintString('reversal_of'),
  reversalId: bigintString('reversal_id'),
  reversedAt: tstz('reversed_at'),
  reversedBy: bigintString('reversed_by'),
  ...auditColumns(),
});

export const journalLines = fin.table('journal_lines', {
  id: identityId(),
  companyId: companyId(),
  entryId: bigintString('entry_id').notNull(),
  lineNo: integer('line_no').notNull(),
  accountId: bigintString('account_id').notNull(),
  debit: numeric('debit', { precision: 18, scale: 2 }).notNull().default('0'),
  credit: numeric('credit', { precision: 18, scale: 2 }).notNull().default('0'),
  costCenterId: bigintString('cost_center_id'),
  customerId: bigintString('customer_id'),
  vendorId: bigintString('vendor_id'),
  productionOrderId: bigintString('production_order_id'),
  /** The tax this line books (0013); a WITHHOLDING code must be confirmed before the entry posts. */
  taxCodeId: bigintString('tax_code_id'),
  narration: text('narration'),
  /** INVENTORY lines posted from 0074 on: the item category whose stock the line values. */
  itemCategoryId: bigintString('item_category_id'),
  ...auditColumns(),
});

// ---- 0074: inventory control account per item category (append-only; the latest row per category is in force)

export const inventoryAccountMap = fin.table('inventory_account_map', {
  id: identityId(),
  companyId: companyId(),
  itemCategoryId: bigintString('item_category_id').notNull(),
  accountId: bigintString('account_id').notNull(),
  previousAccountId: bigintString('previous_account_id'),
  effectiveDate: date('effective_date', { mode: 'string' }),
  stockValue: numeric('stock_value', { precision: 18, scale: 2 }).notNull().default('0'),
  reason: text('reason'),
  ...auditColumns(),
});

// ---- 0023_procurement_pr_po.sql: daily exchange rates (owner 2026-11-25, Q4), PKR per 1 unit

export const exchangeRates = fin.table('exchange_rates', {
  id: identityId(),
  companyId: companyId(),
  currency: text('currency').notNull(),
  rateDate: date('rate_date', { mode: 'string' }).notNull(),
  rate: numeric('rate', { precision: 18, scale: 6 }).notNull(),
  source: text('source').notNull(),
  ...auditColumns(),
});

// ---- 0059_batch_close.sql: dated cost rates per production line (Finance Manager, fin.cost_rate.manage)

export const costRates = fin.table('cost_rates', {
  id: identityId(),
  companyId: companyId(),
  productionLineId: bigintString('production_line_id').notNull(),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  machineRate: numeric('machine_rate', { precision: 18, scale: 6 }).notNull(),
  labourRate: numeric('labour_rate', { precision: 18, scale: 6 }).notNull(),
  overheadPct: numeric('overhead_pct', { precision: 9, scale: 4 }).notNull(),
  notes: text('notes'),
  ...auditColumns(),
});

// ---- 0091_fixed_assets.sql (owner 2026-12-04, FIN-06)

export const assetCategories = fin.table('asset_categories', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  method: text('method').$type<DepreciationMethod>().notNull(),
  ratePct: numeric('rate_pct', { precision: 9, scale: 4 }).notNull(),
  costAccountId: bigintString('cost_account_id').notNull(),
  accumAccountId: bigintString('accum_account_id').notNull(),
  expenseAccountId: bigintString('expense_account_id').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  isPlaceholder: boolean('is_placeholder').notNull().default(false),
  ...auditColumns(),
});

export const fixedAssets = fin.table('fixed_assets', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  name: text('name').notNull(),
  categoryId: bigintString('category_id').notNull(),
  location: text('location'),
  serialNo: text('serial_no'),
  vendorId: bigintString('vendor_id'),
  acquisitionDate: date('acquisition_date', { mode: 'string' }).notNull(),
  inServiceDate: date('in_service_date', { mode: 'string' }).notNull(),
  depreciationStart: date('depreciation_start', { mode: 'string' }).notNull(),
  cost: numeric('cost', { precision: 18, scale: 2 }).notNull(),
  residualValue: numeric('residual_value', { precision: 18, scale: 2 }).notNull().default('0'),
  openingAccumulated: numeric('opening_accumulated', { precision: 18, scale: 2 }).notNull().default('0'),
  notes: text('notes'),
  status: text('status').$type<FixedAssetStatus>().notNull(),
  capitalisationDate: date('capitalisation_date', { mode: 'string' }),
  acquisitionJournalId: bigintString('acquisition_journal_id'),
  disposalDate: date('disposal_date', { mode: 'string' }),
  disposalProceeds: numeric('disposal_proceeds', { precision: 18, scale: 2 }),
  accumulatedAtDisposal: numeric('accumulated_at_disposal', { precision: 18, scale: 2 }),
  disposalGain: numeric('disposal_gain', { precision: 18, scale: 2 }),
  disposalReason: text('disposal_reason'),
  disposalJournalId: bigintString('disposal_journal_id'),
  disposedBy: bigintString('disposed_by'),
  ...auditColumns(),
});

export const depreciationRuns = fin.table('depreciation_runs', {
  id: identityId(),
  companyId: companyId(),
  periodId: bigintString('period_id').notNull(),
  periodMonth: date('period_month', { mode: 'string' }).notNull(),
  runDate: date('run_date', { mode: 'string' }).notNull(),
  total: numeric('total', { precision: 18, scale: 2 }).notNull(),
  journalId: bigintString('journal_id'),
  status: text('status').$type<DepreciationRunStatus>().notNull(),
  reversedBy: bigintString('reversed_by'),
  reversedAt: tstz('reversed_at'),
  reversalDate: date('reversal_date', { mode: 'string' }),
  reversalReason: text('reversal_reason'),
  ...auditColumns(),
});

export const depreciationLines = fin.table('depreciation_lines', {
  id: identityId(),
  companyId: companyId(),
  runId: bigintString('run_id').notNull(),
  assetId: bigintString('asset_id').notNull(),
  month: date('month', { mode: 'string' }).notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  ...auditColumns(),
});

// ---- 0106_requisition_budgets.sql (owner 2026-12-04, PRC-04)

export const budgets = fin.table('budgets', {
  id: identityId(),
  companyId: companyId(),
  fiscalPeriodId: bigintString('fiscal_period_id').notNull(),
  department: text('department').notNull(),
  accountId: bigintString('account_id').notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  notes: text('notes'),
  ...auditColumns(),
});

// ---- 0108_bank_reconciliation.sql (owner 2026-12-05, FIN-02)

export const bankReconciliations = fin.table('bank_reconciliations', {
  id: identityId(),
  companyId: companyId(),
  accountId: bigintString('account_id').notNull(),
  month: date('month', { mode: 'string' }).notNull(),
  statementOpening: numeric('statement_opening', { precision: 18, scale: 2 }).notNull(),
  statementClosing: numeric('statement_closing', { precision: 18, scale: 2 }).notNull(),
  status: text('status').$type<BankReconciliationStatus>().notNull(),
  bookBalance: numeric('book_balance', { precision: 18, scale: 2 }),
  lockedBy: bigintString('locked_by'),
  lockedAt: tstz('locked_at'),
  esignId: bigintString('esign_id'),
  notes: text('notes'),
  ...auditColumns(),
});

export const bankStatementLines = fin.table('bank_statement_lines', {
  id: identityId(),
  companyId: companyId(),
  accountId: bigintString('account_id').notNull(),
  txnDate: date('txn_date', { mode: 'string' }).notNull(),
  description: text('description').notNull(),
  reference: text('reference'),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  source: text('source').$type<'IMPORT' | 'MANUAL'>().notNull(),
  importRef: text('import_ref'),
  status: text('status').$type<BankStatementLineStatus>().notNull(),
  voidReason: text('void_reason'),
  ...auditColumns(),
});

export const bankMatches = fin.table('bank_matches', {
  id: identityId(),
  companyId: companyId(),
  accountId: bigintString('account_id').notNull(),
  kind: text('kind').$type<'AUTO' | 'MANUAL'>().notNull(),
  status: text('status').$type<BankMatchStatus>().notNull(),
  matchDate: date('match_date', { mode: 'string' }).notNull(),
  ...auditColumns(),
});

export const bankMatchLines = fin.table('bank_match_lines', {
  id: identityId(),
  companyId: companyId(),
  matchId: bigintString('match_id').notNull(),
  statementLineId: bigintString('statement_line_id'),
  journalLineId: bigintString('journal_line_id'),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(),
  lineDate: date('line_date', { mode: 'string' }),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});
