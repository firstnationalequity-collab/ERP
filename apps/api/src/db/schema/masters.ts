// Drizzle description of the `master` schema. Source of truth: src/db/migrations/0008_masters.sql (+ 0011 item status).
import { sql } from 'drizzle-orm';
import { boolean, date, integer, numeric, pgSchema, text } from 'drizzle-orm/pg-core';
import type {
  AddressType,
  ApprovedSourceStatus,
  AssayBasis,
  MaterialSupplier,
  FormulaStatus,
  ItemStatus,
  ItemType,
  PartyStatus,
  PriceListStatus,
  StorageZone,
  TaxKind,
  WhtBase,
} from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId } from './columns';

export const master = pgSchema('master');

const storageRangeColumns = () => ({
  minTemperature: numeric('min_temperature', { precision: 6, scale: 2 }),
  maxTemperature: numeric('max_temperature', { precision: 6, scale: 2 }),
  minHumidity: numeric('min_humidity', { precision: 6, scale: 2 }),
  maxHumidity: numeric('max_humidity', { precision: 6, scale: 2 }),
});

export const partyContacts = master.table('party_contacts', {
  id: identityId(), companyId: companyId(), customerId: bigintString('customer_id'), vendorId: bigintString('vendor_id'),
  name: text('name').notNull(), designation: text('designation'), phone: text('phone'), email: text('email'),
  isPrimary: boolean('is_primary').notNull().default(false), ...auditColumns(),
});

export const taxCodes = master.table('tax_codes', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  kind: text('kind').$type<TaxKind>().notNull(),
  rate: numeric('rate', { precision: 9, scale: 4 }).notNull(),
  isPlaceholder: boolean('is_placeholder').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  // 0032 (owner 2026-11-26), WITHHOLDING only: `rate` is the filer rate.
  nonFilerRate: numeric('non_filer_rate', { precision: 9, scale: 4 }),
  whtBase: text('wht_base').$type<WhtBase>(),
  whtBaseConfirmed: boolean('wht_base_confirmed').notNull().default(false),
  ...auditColumns(),
});

export const uoms = master.table('uoms', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const itemCategories = master.table('item_categories', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const items = master.table('items', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  type: text('type').$type<ItemType>().notNull(),
  categoryId: bigintString('category_id').notNull(),
  baseUomId: bigintString('base_uom_id').notNull(),
  taxCodeId: bigintString('tax_code_id'),
  minStockQty: numeric('min_stock_qty', { precision: 18, scale: 4 }),
  shelfLifeDays: integer('shelf_life_days'),
  /** FG items only: shelf life in months; expiry = last day of (mfg month + months − 1) (owner 2026-12-01; 0058). */
  shelfLifeMonths: integer('shelf_life_months'),
  retestDays: integer('retest_days'),
  isControlled: boolean('is_controlled').notNull().default(false),
  /** PM only: printed packaging reconciled per batch (owner 2026-12-04, PRD-06; 0098). */
  isPrinted: boolean('is_printed').notNull().default(false),
  // Owner 2026-11-25 (0028): defaults by type in the insert trigger; after DRAFT a change needs a QA countersign.
  qcRequired: boolean('qc_required').notNull(),
  storageZone: text('storage_zone').$type<StorageZone>().notNull().default('AMBIENT'),
  ...storageRangeColumns(),
  /** Changed only through core/transition (0011). */
  status: text('status').$type<ItemStatus>().notNull(),
  /** Generated: status = 'ACTIVE'. Never written. */
  isActive: boolean('is_active').generatedAlwaysAs(sql`status = 'ACTIVE'`),
  ...auditColumns(),
});

export const uomConversions = master.table('uom_conversions', {
  id: identityId(),
  companyId: companyId(),
  itemId: bigintString('item_id'),
  fromUomId: bigintString('from_uom_id').notNull(),
  toUomId: bigintString('to_uom_id').notNull(),
  factor: numeric('factor', { precision: 18, scale: 6 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const warehouses = master.table('warehouses', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  address: text('address'),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const locations = master.table('locations', {
  id: identityId(),
  companyId: companyId(),
  warehouseId: bigintString('warehouse_id').notNull(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  storageZone: text('storage_zone').$type<StorageZone>().notNull().default('AMBIENT'),
  ...storageRangeColumns(),
  isReturnsArea: boolean('is_returns_area').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const customers = master.table('customers', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  ntn: text('ntn'),
  cnic: text('cnic'),
  strn: text('strn'),
  creditLimit: numeric('credit_limit', { precision: 18, scale: 2 }).notNull().default('0'),
  paymentTermsDays: integer('payment_terms_days').notNull().default(0),
  isTollCustomer: boolean('is_toll_customer').notNull().default(false),
  status: text('status').$type<PartyStatus>().notNull(),
  ...auditColumns(),
});

export const customerAddresses = master.table('customer_addresses', {
  id: identityId(),
  companyId: companyId(),
  customerId: bigintString('customer_id').notNull(),
  type: text('type').$type<AddressType>().notNull(),
  line1: text('line1').notNull(),
  line2: text('line2'),
  city: text('city').notNull(),
  province: text('province'),
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const vendors = master.table('vendors', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  ntn: text('ntn'),
  cnic: text('cnic'),
  strn: text('strn'),
  isForeign: boolean('is_foreign').notNull().default(false),
  country: text('country').notNull().default('PK'),
  currency: text('currency').notNull().default('PKR'),
  bankName: text('bank_name'),
  bankAccount: text('bank_account'),
  paymentTermsDays: integer('payment_terms_days').notNull().default(0),
  whtTaxCodeId: bigintString('wht_tax_code_id'), // 0031
  isFiler: boolean('is_filer'),
  filerCheckedOn: date('filer_checked_on', { mode: 'string' }),
  status: text('status').$type<PartyStatus>().notNull(),
  ...auditColumns(),
});

export const approvedSources = master.table('approved_sources', {
  id: identityId(),
  companyId: companyId(),
  vendorId: bigintString('vendor_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  manufacturer: text('manufacturer').notNull(),
  manufacturingSite: text('manufacturing_site').notNull(),
  notes: text('notes'),
  status: text('status').$type<ApprovedSourceStatus>().notNull(),
  ...auditColumns(),
});

export const products = master.table('products', {
  id: identityId(),
  companyId: companyId(),
  itemId: bigintString('item_id').notNull(),
  customerId: bigintString('customer_id'),
  registrationNo: text('registration_no'),
  hsCode: text('hs_code'),
  fbrUom: text('fbr_uom'),
  artworkVersion: text('artwork_version'),
  qualityAgreementSignedOn: date('quality_agreement_signed_on', { mode: 'string' }),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const masterFormulas = master.table('master_formulas', {
  id: identityId(),
  companyId: companyId(),
  productId: bigintString('product_id').notNull(),
  version: integer('version').notNull(),
  batchSize: numeric('batch_size', { precision: 18, scale: 4 }).notNull(),
  batchUomId: bigintString('batch_uom_id').notNull(),
  notes: text('notes'),
  /** 0057: the product's yield range (fixed after DRAFT). */
  yieldMinPct: numeric('yield_min_pct', { precision: 9, scale: 4 }),
  yieldMaxPct: numeric('yield_max_pct', { precision: 9, scale: 4 }),
  status: text('status').$type<FormulaStatus>().notNull(),
  ...auditColumns(),
});

export const masterFormulaLines = master.table('master_formula_lines', {
  id: identityId(),
  companyId: companyId(),
  formulaId: bigintString('formula_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: bigintString('item_id').notNull(),
  qtyPerBatch: numeric('qty_per_batch', { precision: 18, scale: 4 }).notNull(),
  uomId: bigintString('uom_id').notNull(),
  isApi: boolean('is_api').notNull().default(false),
  isFiller: boolean('is_filler').notNull().default(false),
  assayBasis: text('assay_basis').$type<AssayBasis>(),
  suppliedBy: text('supplied_by').$type<MaterialSupplier>(),
  ...auditColumns(),
});

// 0056: routing of a formula version (edited while DRAFT).
export const masterFormulaStages = master.table('master_formula_stages', {
  id: identityId(),
  companyId: companyId(),
  formulaId: bigintString('formula_id').notNull(),
  stageNo: integer('stage_no').notNull(),
  name: text('name').notNull(),
  instructions: text('instructions'),
  lineClearanceRequired: boolean('line_clearance_required').notNull().default(true),
  ipcRequired: boolean('ipc_required').notNull().default(false),
  ...auditColumns(),
});

// 0092: IPC checks with numeric limits of a formula stage (edited while DRAFT).
export const formulaStageIpcChecks = master.table('formula_stage_ipc_checks', {
  id: identityId(),
  companyId: companyId(),
  formulaId: bigintString('formula_id').notNull(),
  formulaStageId: bigintString('formula_stage_id').notNull(),
  seq: integer('seq').notNull(),
  name: text('name').notNull(),
  unit: text('unit'),
  lowerLimit: numeric('lower_limit', { precision: 18, scale: 4 }),
  upperLimit: numeric('upper_limit', { precision: 18, scale: 4 }),
  ...auditColumns(),
});

// 0056: production lines (rooms / lines a batch stage runs on).
export const productionLines = master.table('production_lines', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

export const priceLists = master.table('price_lists', {
  id: identityId(),
  companyId: companyId(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  customerId: bigintString('customer_id'),
  currency: text('currency').notNull().default('PKR'),
  validFrom: date('valid_from', { mode: 'string' }).notNull(),
  validTo: date('valid_to', { mode: 'string' }),
  isActive: boolean('is_active').notNull().default(true),
  // 0045: approval before a list prices anything.
  status: text('status').$type<PriceListStatus>().notNull(),
  submittedBy: bigintString('submitted_by'),
  supersedesId: bigintString('supersedes_id'),
  ...auditColumns(),
});

export const priceListLines = master.table('price_list_lines', {
  id: identityId(),
  companyId: companyId(),
  priceListId: bigintString('price_list_id').notNull(),
  itemId: bigintString('item_id').notNull(),
  uomId: bigintString('uom_id').notNull(),
  unitPrice: numeric('unit_price', { precision: 18, scale: 6 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  ...auditColumns(),
});

/** 0045: DRAP-notified MRP per pack of a product from a day; insert-only, countersigned. */
export const productMrps = master.table('product_mrps', {
  id: identityId(),
  companyId: companyId(),
  productId: bigintString('product_id').notNull(),
  uomId: bigintString('uom_id').notNull(),
  mrp: numeric('mrp', { precision: 18, scale: 2 }).notNull(),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  notificationRef: text('notification_ref').notNull(),
  reason: text('reason').notNull(),
  countersignEsignId: bigintString('countersign_esign_id').notNull(),
  ...auditColumns(),
});

// ---- 0109_controlled_substances.sql (owner 2026-12-05, API-06)
export const controlledQuotas = master.table('controlled_quotas', {
  id: identityId(),
  companyId: companyId(),
  itemId: bigintString('item_id').notNull(),
  quotaYear: integer('quota_year').notNull(),
  quotaQty: numeric('quota_qty', { precision: 18, scale: 4 }).notNull(),
  authorityRef: text('authority_ref').notNull(),
  notes: text('notes'),
  ...auditColumns(),
});
