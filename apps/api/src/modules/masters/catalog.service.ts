// Simple masters: tax codes (fin.master.manage), UoM / categories / conversions (master.item.manage; items: items.service),
// warehouses / locations (master.location.manage), price lists (master.price.manage; approval master.price.approve). Reads: master.view.
// Production lines (master.production_line.manage; 0056).
// Masters are never deleted; they are deactivated (DB: core.forbid_delete). Permission keys are checked in
// the routes; references to other masters must exist and be active.
import { Decimal } from 'decimal.js';
import { eq } from 'drizzle-orm';
import { PriceListStatus, validStorageRanges } from '@albert/shared';
import type {
  CategoryDto,
  ConversionDto,
  CreateCategoryRequest,
  CreateConversionRequest,
  CreateLocationRequest,
  CreatePriceListLineRequest,
  CreatePriceListRequest,
  CreateTaxCodeRequest,
  CreateUomRequest,
  CreateWarehouseRequest,
  CreateProductionLineRequest,
  ProductionLineDto,
  UpdateProductionLineRequest,
  LocationDto,
  MasterListQuery,
  MrpWarning,
  Page,
  PriceListDto,
  PriceListLineDto,
  PriceLookupDto,
  PriceLookupQuery,
  SupersedePriceListRequest,
  TaxCodeDto,
  UomDto,
  UpdateLocationRequest,
  UpdateNameRequest,
  UpdatePriceListLineRequest,
  UpdatePriceListRequest,
  UpdateTaxCodeRequest,
  UpdateWarehouseRequest,
  WarehouseDto,
} from '@albert/shared';
import { db, inTransaction, withTransaction, type Queryable, type Tx } from '../../db/client';
import { addDays, companyToday } from '../../core/dates';
import {
  itemCategories,
  locations,
  priceLists,
  taxCodes,
  uomConversions,
  uoms,
  productionLines,
  warehouses,
} from '../../db/schema/masters';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition, type Actor } from '../../core/transition/transition';
import { latestApprovalIds, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import * as repo from './masters.repo';
import { assertReference, found, page, paging, sent, setActive, stamped } from './common';

/** Masters with an is_active flag, by URL resource name. */
export const ACTIVE_FLAG_MASTERS = {
  'tax-codes': { entity: 'master.tax_codes', label: 'Tax code' },
  uoms: { entity: 'master.uoms', label: 'Unit of measure' },
  'item-categories': { entity: 'master.item_categories', label: 'Item category' },
  'uom-conversions': { entity: 'master.uom_conversions', label: 'Unit conversion' },
  warehouses: { entity: 'master.warehouses', label: 'Warehouse' },
  'production-lines': { entity: 'master.production_lines', label: 'Production line' },
  locations: { entity: 'master.locations', label: 'Location' },
  'customer-addresses': { entity: 'master.customer_addresses', label: 'Customer address' },
  products: { entity: 'master.products', label: 'Product' },
  'price-lists': { entity: 'master.price_lists', label: 'Price list' },
  'price-list-lines': { entity: 'master.price_list_lines', label: 'Price list line' },
} as const;
export type ActiveFlagResource = keyof typeof ACTIVE_FLAG_MASTERS;

/** Activate or deactivate (deactivation needs a reason, stored in the audit log). */
export async function setMasterActive(
  auth: AuthContext,
  resource: ActiveFlagResource,
  id: string,
  active: boolean,
  reason: string | undefined,
): Promise<void> {
  const { entity, label } = ACTIVE_FLAG_MASTERS[resource];
  const auditReason = reason ?? (active ? 'activate' : 'deactivate');
  await withTransaction(txContext(auth, `${label}: ${auditReason}`), async (tx) => {
    if (resource === 'price-lists' || resource === 'price-list-lines') await assertPriceActiveChange(tx, auth.companyId, resource, id, active);
    await setActive(tx, entity, auth.companyId, id, active, label);
  });
}

// ---------------------------------------------------------------- tax codes

export async function listTaxCodes(auth: AuthContext, query: MasterListQuery): Promise<Page<TaxCodeDto>> {
  const where = repo.listWhere(taxCodes.companyId, { ...query, searchCols: [taxCodes.code, taxCodes.name], activeCol: taxCodes.isActive }, auth.companyId);
  const rows = await repo.listTaxCodes(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, taxCodes, where), query);
}
export async function getTaxCode(auth: AuthContext, id: string): Promise<TaxCodeDto> {
  return stamped(found(await repo.findTaxCode(db, auth.companyId, id), 'Tax code'));
}
/**
 * WITHHOLDING codes (owner 2026-11-26, 0032): filer rate (`rate`), non-filer rate and base (incl. / excl. sales tax).
 * Confirming the rates (isPlaceholder false) needs the non-filer rate; a confirmed base stays confirmed. The DB
 * (master.guard_wht_code) re-checks.
 */
function assertWhtFields(kind: TaxCodeDto['kind'], v: { nonFilerRate?: string | null; whtBase?: string; whtBaseConfirmed?: boolean }): void {
  if (kind !== 'WITHHOLDING' && ((v.nonFilerRate ?? null) !== null || v.whtBase !== undefined || v.whtBaseConfirmed === true)) {
    throw new AppError('VALIDATION_FAILED', 'Only a withholding code has a non-filer rate and a WHT base', { field: 'whtBase' });
  }
}

export async function createTaxCode(auth: AuthContext, input: CreateTaxCodeRequest): Promise<TaxCodeDto> {
  assertWhtFields(input.kind, input);
  if (input.kind === 'WITHHOLDING' && !input.isPlaceholder && (input.nonFilerRate ?? null) === null) {
    throw new AppError('VALIDATION_FAILED', 'Give the non-filer rate before confirming the rates', { field: 'nonFilerRate' });
  }
  const row = await withTransaction(txContext(auth), (tx) =>
    repo.insertTaxCode(tx, {
      code: input.code,
      name: input.name,
      kind: input.kind,
      rate: input.rate,
      isPlaceholder: input.isPlaceholder,
      ...(input.kind === 'WITHHOLDING'
        ? { nonFilerRate: input.nonFilerRate ?? null, whtBase: input.whtBase ?? 'INCL_SALES_TAX', whtBaseConfirmed: input.whtBaseConfirmed ?? false }
        : {}),
    }),
  );
  return stamped(row);
}
export async function updateTaxCode(auth: AuthContext, id: string, input: UpdateTaxCodeRequest): Promise<TaxCodeDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const tc = found(await repo.findTaxCode(tx, auth.companyId, id), 'Tax code');
    if (input.isPlaceholder === true && !tc.isPlaceholder) {
      throw new AppError('VALIDATION_FAILED', 'A confirmed tax code cannot be marked placeholder again', { field: 'isPlaceholder' });
    }
    assertWhtFields(tc.kind, input);
    if (input.whtBaseConfirmed === false && tc.whtBaseConfirmed) {
      throw new AppError('VALIDATION_FAILED', 'A confirmed WHT base stays confirmed', { field: 'whtBaseConfirmed' });
    }
    const placeholder = input.isPlaceholder ?? tc.isPlaceholder;
    const nonFiler = input.nonFilerRate === undefined ? tc.nonFilerRate : input.nonFilerRate;
    if (tc.kind === 'WITHHOLDING' && !placeholder && nonFiler === null && (tc.isPlaceholder || tc.nonFilerRate !== null)) {
      throw new AppError('VALIDATION_FAILED', 'Give the non-filer rate before confirming the rates', { field: 'nonFilerRate' });
    }
    const changes = sent(input);
    // Confirming a seeded rate drops the "RATE NOT CONFIRMED" label unless Finance gives a new name.
    if (input.isPlaceholder === false && tc.isPlaceholder && input.name === undefined && tc.name.endsWith(RATE_NOT_CONFIRMED)) {
      changes.name = tc.name.slice(0, -RATE_NOT_CONFIRMED.length);
    }
    await repo.updateTaxCode(tx, id, changes);
  });
  return getTaxCode(auth, id);
}

const RATE_NOT_CONFIRMED = ' - RATE NOT CONFIRMED';

/**
 * For modules that book tax (vendor invoices/payments, M3/M8): a WITHHOLDING code must be confirmed by Finance
 * before anything using it is posted (owner, 18-11-2026). The journal guard (0013) refuses it again at posting.
 */
export async function assertTaxRateConfirmed(tx: Tx, companyId: string, taxCodeId: string): Promise<void> {
  const tc = found(await repo.findTaxCode(tx, companyId, taxCodeId), 'Tax code');
  if (tc.kind === 'WITHHOLDING' && tc.isPlaceholder) {
    throw new AppError('TAX_RATE_NOT_CONFIRMED', `Withholding tax ${tc.code} has a placeholder rate; Finance must confirm it before it is posted`, {
      taxCode: tc.code,
    });
  }
  // Owner 2026-11-26: the base (incl. / excl. sales tax) is confirmed too.
  if (tc.kind === 'WITHHOLDING' && !tc.whtBaseConfirmed) {
    throw new AppError('TAX_RATE_NOT_CONFIRMED', `The base of withholding tax ${tc.code} (incl. or excl. sales tax) is not confirmed; Finance must confirm it before it is posted`, {
      taxCode: tc.code,
      unconfirmed: 'BASE',
    });
  }
}

// ---------------------------------------------------------------- UoM and categories

export async function listUoms(auth: AuthContext, query: MasterListQuery): Promise<Page<UomDto>> {
  const where = repo.listWhere(uoms.companyId, { ...query, searchCols: [uoms.code, uoms.name], activeCol: uoms.isActive }, auth.companyId);
  const rows = await repo.listUoms(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, uoms, where), query);
}
export async function getUom(auth: AuthContext, id: string): Promise<UomDto> {
  return stamped(found(await repo.findUom(db, auth.companyId, id), 'Unit of measure'));
}
export async function createUom(auth: AuthContext, input: CreateUomRequest, transaction?: Tx): Promise<UomDto> {
  return stamped(await inTransaction(transaction, txContext(auth), (tx) => repo.insertUom(tx, input)));
}
export async function updateUom(auth: AuthContext, id: string, input: UpdateNameRequest): Promise<UomDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findUom(tx, auth.companyId, id), 'Unit of measure');
    await repo.updateUom(tx, id, input);
  });
  return getUom(auth, id);
}

export async function listCategories(auth: AuthContext, query: MasterListQuery): Promise<Page<CategoryDto>> {
  const where = repo.listWhere(
    itemCategories.companyId,
    { ...query, searchCols: [itemCategories.code, itemCategories.name], activeCol: itemCategories.isActive },
    auth.companyId,
  );
  const rows = await repo.listCategories(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, itemCategories, where), query);
}
/** For Finance (inventory account map, 0074): every item category of the company, active or not, by code. */
export async function itemCategoryRefs(q: Queryable, companyId: string): Promise<{ id: string; code: string; name: string; isActive: boolean }[]> {
  return repo.allCategories(q, companyId);
}

export async function getCategory(auth: AuthContext, id: string): Promise<CategoryDto> {
  return stamped(found(await repo.findCategory(db, auth.companyId, id), 'Item category'));
}
export async function createCategory(auth: AuthContext, input: CreateCategoryRequest): Promise<CategoryDto> {
  return stamped(await withTransaction(txContext(auth), (tx) => repo.insertCategory(tx, input)));
}
export async function updateCategory(auth: AuthContext, id: string, input: UpdateNameRequest): Promise<CategoryDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findCategory(tx, auth.companyId, id), 'Item category');
    await repo.updateCategory(tx, id, input);
  });
  return getCategory(auth, id);
}

// ---------------------------------------------------------------- unit conversions

export async function listConversions(auth: AuthContext, query: MasterListQuery): Promise<Page<ConversionDto>> {
  const where = repo.listWhere(
    uomConversions.companyId,
    { ...query, search: undefined, searchCols: [], activeCol: uomConversions.isActive, extra: [query.itemId ? eq(uomConversions.itemId, query.itemId) : undefined] },
    auth.companyId,
  );
  const rows = await repo.listConversions(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, uomConversions, where), query);
}
export async function getConversion(auth: AuthContext, id: string): Promise<ConversionDto> {
  return stamped(found(await repo.findConversion(db, auth.companyId, id), 'Unit conversion'));
}
/** Conversions are never edited (documents may have used the factor): deactivate and add a new one. */
export async function createConversion(auth: AuthContext, input: CreateConversionRequest, transaction?: Tx): Promise<ConversionDto> {
  const row = await inTransaction(transaction, txContext(auth), async (tx) => {
    if (input.itemId) await assertReference(tx, 'master.items', auth.companyId, input.itemId, 'Item');
    await assertReference(tx, 'master.uoms', auth.companyId, input.fromUomId, 'From unit');
    await assertReference(tx, 'master.uoms', auth.companyId, input.toUomId, 'To unit');
    return repo.insertConversion(tx, { ...input, itemId: input.itemId ?? null });
  });
  return stamped(row);
}

// ---------------------------------------------------------------- warehouses and locations

export async function listWarehouses(auth: AuthContext, query: MasterListQuery): Promise<Page<WarehouseDto>> {
  const where = repo.listWhere(warehouses.companyId, { ...query, searchCols: [warehouses.code, warehouses.name], activeCol: warehouses.isActive }, auth.companyId);
  const rows = await repo.listWarehouses(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, warehouses, where), query);
}
export async function getWarehouse(auth: AuthContext, id: string): Promise<WarehouseDto> {
  return stamped(found(await repo.findWarehouse(db, auth.companyId, id), 'Warehouse'));
}
export async function createWarehouse(auth: AuthContext, input: CreateWarehouseRequest, transaction?: Tx): Promise<WarehouseDto> {
  return stamped(await inTransaction(transaction, txContext(auth), (tx) => repo.insertWarehouse(tx, input)));
}
export async function updateWarehouse(auth: AuthContext, id: string, input: UpdateWarehouseRequest): Promise<WarehouseDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findWarehouse(tx, auth.companyId, id), 'Warehouse');
    await repo.updateWarehouse(tx, id, sent(input));
  });
  return getWarehouse(auth, id);
}

// ---------------------------------------------------------------- production lines (0056)

export async function listProductionLines(auth: AuthContext, query: MasterListQuery): Promise<Page<ProductionLineDto>> {
  const where = repo.listWhere(
    productionLines.companyId,
    { ...query, searchCols: [productionLines.code, productionLines.name], activeCol: productionLines.isActive },
    auth.companyId,
  );
  const rows = await repo.listProductionLines(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, productionLines, where), query);
}
export async function getProductionLine(auth: AuthContext, id: string): Promise<ProductionLineDto> {
  return stamped(found(await repo.findProductionLine(db, auth.companyId, id), 'Production line'));
}
export async function createProductionLine(auth: AuthContext, input: CreateProductionLineRequest): Promise<ProductionLineDto> {
  return stamped(await withTransaction(txContext(auth), (tx) => repo.insertProductionLine(tx, { code: input.code, name: input.name, notes: input.notes ?? null })));
}
export async function updateProductionLine(auth: AuthContext, id: string, input: UpdateProductionLineRequest): Promise<ProductionLineDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findProductionLine(tx, auth.companyId, id), 'Production line');
    await repo.updateProductionLine(tx, id, sent(input));
  });
  return getProductionLine(auth, id);
}

export async function listLocations(auth: AuthContext, query: MasterListQuery): Promise<Page<LocationDto>> {
  const where = repo.listWhere(
    locations.companyId,
    {
      ...query,
      searchCols: [locations.code, locations.name],
      activeCol: locations.isActive,
      extra: [query.warehouseId ? eq(locations.warehouseId, query.warehouseId) : undefined],
    },
    auth.companyId,
  );
  const rows = await repo.listLocations(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, locations, where), query);
}
export async function getLocation(auth: AuthContext, id: string): Promise<LocationDto> {
  return stamped(found(await repo.findLocation(db, auth.companyId, id), 'Location'));
}
export async function createLocation(auth: AuthContext, input: CreateLocationRequest, transaction?: Tx): Promise<LocationDto> {
  const row = await inTransaction(transaction, txContext(auth), async (tx) => {
    await assertReference(tx, 'master.warehouses', auth.companyId, input.warehouseId, 'Warehouse');
    return repo.insertLocation(tx, input);
  });
  return stamped(row);
}
export async function updateLocation(auth: AuthContext, id: string, input: UpdateLocationRequest): Promise<LocationDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const location = found(await repo.findLocation(tx, auth.companyId, id), 'Location');
    const changes = sent(input);
    if (!validStorageRanges({ ...location, ...changes })) {
      throw new AppError('VALIDATION_FAILED', 'Give a valid minimum and maximum for each storage range');
    }
    await repo.updateLocation(tx, id, changes);
  });
  return getLocation(auth, id);
}

// ---------------------------------------------------------------- price lists
//
// 0044: a day that has passed keeps its prices; one ACTIVE list per customer (or general) and currency on a day.
// 0045 (owner request 30-11-2026; details agent default, PENDING OWNER): a new or copied list starts DRAFT and prices
// nothing until approved (PRICE_LIST approval, Sales Manager step; creator / submitter ≠ approver):
//   DRAFT (editable) → PENDING_APPROVAL (submit; locked) → ACTIVE (approved; locked) — rejected → DRAFT.
// An ACTIVE list keeps its customer, currency, first day and lines; its name and last day may change (0044 rules
// when in force). A PKR price is never above the product's MRP on any of the list's days. The DB re-checks all of it
// (master.guard_price_list_history / guard_price_line_history / guard_price_list_insert, price_lists_no_overlap).

export const PRICE_LIST_TABLE = 'master.price_lists';
export const PRICE_LIST_DOC_TYPE = 'PRICE_LIST';

export const PriceListMoves = defineTransitions<PriceListStatus>({
  entityTable: PRICE_LIST_TABLE,
  statuses: PriceListStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'master.price.manage' },
    { from: 'DRAFT', to: 'PENDING_APPROVAL', permission: 'master.price.manage' },
    { from: 'PENDING_APPROVAL', to: 'ACTIVE', permission: 'master.price.approve' },
    { from: 'PENDING_APPROVAL', to: 'DRAFT', permission: 'master.price.approve', reasonRequired: true },
  ],
});

/** The list has been in force on a day before `today` (only an approved list is ever in force). */
function inForce(list: repo.PriceListRow, today: string): boolean {
  return list.status === 'ACTIVE' && list.validFrom < today;
}
function refuseInForce(list: repo.PriceListRow, what: string): never {
  throw new AppError('PRICE_LIST_IN_FORCE', `Price list ${list.code} has been in force since ${list.validFrom}: ${what}`, {
    priceListId: list.id,
    validFrom: list.validFrom,
  });
}
function refuseLocked(list: repo.PriceListRow, what: string): never {
  throw new AppError(
    'PRICE_LIST_LOCKED',
    `Price list ${list.code} is ${list.status === 'ACTIVE' ? 'approved' : 'waiting for approval'}: ${what}`,
    { priceListId: list.id, status: list.status },
  );
}
/** Lines can change only on a DRAFT list. */
function assertLinesEditable(list: repo.PriceListRow, today: string): void {
  if (inForce(list, today)) refuseInForce(list, 'put new prices on a new list (New prices)');
  if (list.status !== 'DRAFT') refuseLocked(list, 'its prices change only on a new list (New prices)');
}
function refuseBackdated(validFrom: string, today: string): void {
  if (validFrom < today) {
    throw new AppError('PRICE_LIST_BACKDATED', 'A price list cannot start before today', { field: 'validFrom', validFrom, today });
  }
}
async function assertNoOverlap(
  q: Queryable,
  companyId: string,
  v: { customerId: string | null; currency: string; validFrom: string; validTo: string | null; excludeId?: string; alsoExcludeId?: string | null },
): Promise<void> {
  const other = await repo.findOverlappingPriceList(q, companyId, v);
  if (other) {
    throw new AppError('PRICE_LIST_OVERLAP', `Price list ${other.code} for this customer and currency already covers some of these days`, {
      priceListId: other.id,
      code: other.code,
      validFrom: other.validFrom,
      validTo: other.validTo,
    });
  }
}
async function lockedList(tx: Tx, companyId: string, id: string): Promise<repo.PriceListRow> {
  return found(await repo.lockPriceList(tx, companyId, id), 'Price list');
}

// ---------------------------------------------------------------- MRP check (0045)

export interface MrpCheck {
  /** The MRP ceiling in this unit (lowest MRP on the days checked); null = none recorded, or not a PKR price. */
  ceiling: string | null;
  warning: MrpWarning | null;
}

/**
 * The DRAP-notified MRP caps every PKR price (0045): `unitPrice` in `uomId` may not be above the lowest MRP in effect
 * on any day of [from, to] (to null = open-ended). No MRP recorded: allowed with the warning MRP_MISSING. Other
 * currencies (export) are not checked. Exported for quotations and sales orders (check on the document's date).
 * PRICE_ABOVE_MRP / MRP_UNIT_NOT_CONVERTIBLE (422).
 */
export async function checkMrp(
  q: Queryable,
  v: { itemId: string; uomId: string; currency: string; unitPrice: string; from: string; to: string | null },
): Promise<MrpCheck> {
  if (v.currency !== 'PKR') return { ceiling: null, warning: null };
  const { ceiling, convertible } = await repo.mrpCeiling(q, v);
  if (!convertible) {
    throw new AppError('MRP_UNIT_NOT_CONVERTIBLE', 'The MRP is recorded per another unit and no unit conversion links it to this unit', {
      itemId: v.itemId,
      uomId: v.uomId,
    });
  }
  if (ceiling === null) return { ceiling: null, warning: 'MRP_MISSING' };
  if (new Decimal(v.unitPrice).greaterThan(ceiling)) {
    throw new AppError('PRICE_ABOVE_MRP', `Unit price ${v.unitPrice} is above the MRP (${new Decimal(ceiling).toFixed(6)} in this unit)`, {
      itemId: v.itemId,
      uomId: v.uomId,
      unitPrice: v.unitPrice,
      mrpCeiling: new Decimal(ceiling).toFixed(6),
      from: v.from,
      to: v.to,
    });
  }
  return { ceiling: new Decimal(ceiling).toFixed(6), warning: null };
}

/** For display: the ceiling and warning of a line, never throwing. */
async function lineMrp(q: Queryable, list: repo.PriceListRow, line: repo.PriceListLineRow): Promise<MrpCheck> {
  if (list.currency !== 'PKR') return { ceiling: null, warning: null };
  const { ceiling, convertible } = await repo.mrpCeiling(q, { itemId: line.itemId, uomId: line.uomId, from: list.validFrom, to: list.validTo });
  if (!convertible) return { ceiling: null, warning: 'MRP_UNIT_NOT_CONVERTIBLE' };
  return ceiling === null ? { ceiling: null, warning: 'MRP_MISSING' } : { ceiling: new Decimal(ceiling).toFixed(6), warning: null };
}

async function checkLineMrp(q: Queryable, list: repo.PriceListRow, line: { itemId: string; uomId: string; unitPrice: string }): Promise<void> {
  await checkMrp(q, { ...line, currency: list.currency, from: list.validFrom, to: list.validTo });
}

// ---------------------------------------------------------------- reading

async function priceListLineDto(q: Queryable, list: repo.PriceListRow, row: repo.PriceListLineRow): Promise<PriceListLineDto> {
  const mrp = await lineMrp(q, list, row);
  return { ...stamped(row), mrpCeiling: mrp.ceiling, mrpWarning: mrp.warning };
}

export async function listPriceLists(auth: AuthContext, query: MasterListQuery): Promise<Page<PriceListDto>> {
  const status = query.status && (PriceListStatus as readonly string[]).includes(query.status) ? (query.status as PriceListStatus) : undefined;
  const where = repo.listWhere(
    priceLists.companyId,
    {
      ...query,
      searchCols: [priceLists.code, priceLists.name],
      activeCol: priceLists.isActive,
      extra: [query.customerId ? eq(priceLists.customerId, query.customerId) : undefined, status ? eq(priceLists.status, status) : undefined],
    },
    auth.companyId,
  );
  const rows = await repo.listPriceLists(db, where, paging(query));
  const approvalsOf = await latestApprovalIds(db, auth.companyId, PRICE_LIST_TABLE, rows.map((r) => r.id));
  return page(
    rows.map((r) => ({ ...stamped(r), approvalId: approvalsOf.get(r.id) ?? null })),
    await repo.countWhere(db, priceLists, where),
    query,
  );
}
export async function getPriceList(auth: AuthContext, id: string, q: Queryable = db): Promise<PriceListDto> {
  const row = found(await repo.findPriceList(q, auth.companyId, id), 'Price list');
  const approvalsOf = await latestApprovalIds(q, auth.companyId, PRICE_LIST_TABLE, [id]);
  const lines = await repo.priceListLinesOf(q, id);
  return {
    ...stamped(row),
    approvalId: approvalsOf.get(id) ?? null,
    lines: await Promise.all(lines.map((l) => priceListLineDto(q, row, l))),
  };
}

// ---------------------------------------------------------------- drafting

export async function createPriceList(auth: AuthContext, input: CreatePriceListRequest, transaction?: Tx): Promise<PriceListDto> {
  const row = await inTransaction(transaction, txContext(auth), async (tx) => {
    refuseBackdated(input.validFrom, companyToday());
    if (input.customerId) await assertReference(tx, 'master.customers', auth.companyId, input.customerId, 'Customer');
    const created = await repo.insertPriceList(tx, {
      code: input.code,
      name: input.name,
      customerId: input.customerId ?? null,
      currency: input.currency ?? 'PKR',
      validFrom: input.validFrom,
      validTo: input.validTo ?? null,
      status: 'DRAFT',
    });
    await recordInitialStatus(tx, PriceListMoves, { entityId: created.id, to: 'DRAFT', actor: auth });
    return created;
  });
  return getPriceList(auth, row.id, transaction);
}

export async function updatePriceList(auth: AuthContext, id: string, input: UpdatePriceListRequest): Promise<PriceListDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const list = await lockedList(tx, auth.companyId, id);
    const today = companyToday();
    const changes = sent(input);
    const next = {
      customerId: changes.customerId !== undefined ? changes.customerId : list.customerId,
      currency: changes.currency ?? list.currency,
      validFrom: changes.validFrom ?? list.validFrom,
      validTo: changes.validTo !== undefined ? changes.validTo : list.validTo,
    };
    const fixedChanged = next.customerId !== list.customerId || next.currency !== list.currency || next.validFrom !== list.validFrom;
    if (list.status === 'PENDING_APPROVAL') refuseLocked(list, 'decide its approval first');
    if (list.status === 'ACTIVE') {
      if (fixedChanged) {
        if (inForce(list, today)) refuseInForce(list, 'its customer, currency and first day are fixed');
        refuseLocked(list, 'its customer, currency and first day are fixed');
      }
      if (inForce(list, today)) {
        const yesterday = addDays(today, -1);
        if (next.validTo !== list.validTo && ((list.validTo !== null && list.validTo < yesterday) || (next.validTo !== null && next.validTo < yesterday))) {
          refuseInForce(list, `it cannot end before ${yesterday} (a day that has passed keeps its prices)`);
        }
      }
    } else if (next.validFrom !== list.validFrom) {
      refuseBackdated(next.validFrom, today);
    }
    if (next.customerId && next.customerId !== list.customerId) {
      await assertReference(tx, 'master.customers', auth.companyId, next.customerId, 'Customer');
    }
    if (next.validTo !== null && next.validTo < next.validFrom) {
      throw new AppError('VALIDATION_FAILED', 'Valid-to cannot be before valid-from', { field: 'validTo' });
    }
    if (list.status === 'ACTIVE' && next.validTo !== list.validTo) {
      if (list.isActive) await assertNoOverlap(tx, auth.companyId, { ...next, excludeId: id });
      await assertListWithinMrp(tx, { ...list, validTo: next.validTo });
    }
    await repo.updatePriceList(tx, id, changes);
  });
  return getPriceList(auth, id);
}

export async function addPriceListLine(auth: AuthContext, priceListId: string, input: CreatePriceListLineRequest, transaction?: Tx): Promise<PriceListLineDto> {
  const { row, list } = await inTransaction(transaction, txContext(auth), async (tx) => {
    const l = await lockedList(tx, auth.companyId, priceListId);
    assertLinesEditable(l, companyToday());
    if (!l.isActive) throw new AppError('VALIDATION_FAILED', 'The price list is not active');
    await assertReference(tx, 'master.items', auth.companyId, input.itemId, 'Item');
    await assertReference(tx, 'master.uoms', auth.companyId, input.uomId, 'Unit of measure');
    await checkLineMrp(tx, l, input);
    return { row: await repo.insertPriceListLine(tx, { priceListId, ...input }), list: l };
  });
  return priceListLineDto(transaction ?? db, list, row);
}

export async function updatePriceListLine(auth: AuthContext, lineId: string, input: UpdatePriceListLineRequest): Promise<PriceListLineDto> {
  const list = await withTransaction(txContext(auth), async (tx) => {
    const line = found(await repo.findPriceListLine(tx, auth.companyId, lineId), 'Price list line');
    const l = await lockedList(tx, auth.companyId, line.priceListId);
    assertLinesEditable(l, companyToday());
    if (!line.isActive) throw new AppError('VALIDATION_FAILED', 'The price list line is not active');
    await checkLineMrp(tx, l, { itemId: line.itemId, uomId: line.uomId, unitPrice: input.unitPrice });
    await repo.updatePriceListLine(tx, lineId, input);
    return l;
  });
  return priceListLineDto(db, list, found(await repo.findPriceListLine(db, auth.companyId, lineId), 'Price list line'));
}

/**
 * Activating / deactivating: lines only on a DRAFT list; a list waiting for approval is locked; a list in force keeps
 * its switch (end it with its last day). Re-activating an approved list re-checks overlap and MRP.
 */
async function assertPriceActiveChange(tx: Tx, companyId: string, resource: 'price-lists' | 'price-list-lines', id: string, active: boolean): Promise<void> {
  const line = resource === 'price-list-lines' ? await repo.findPriceListLine(tx, companyId, id) : undefined;
  const listId = resource === 'price-lists' ? id : line?.priceListId;
  if (!listId) return; // setActive reports NOT_FOUND
  const list = await lockedList(tx, companyId, listId);
  const today = companyToday();
  if (resource === 'price-list-lines') {
    assertLinesEditable(list, today);
    if (active && line && !line.isActive) await checkLineMrp(tx, list, line);
    return;
  }
  if (inForce(list, today)) refuseInForce(list, 'end it with its last day instead');
  if (list.status === 'PENDING_APPROVAL') refuseLocked(list, 'decide its approval first');
  if (list.status === 'ACTIVE' && active && !list.isActive) {
    await assertNoOverlap(tx, companyId, { customerId: list.customerId, currency: list.currency, validFrom: list.validFrom, validTo: list.validTo, excludeId: id });
    await assertListWithinMrp(tx, list);
  }
}

async function assertListWithinMrp(q: Queryable, list: repo.PriceListRow): Promise<void> {
  for (const line of await repo.priceListLinesOf(q, list.id)) {
    if (line.isActive) await checkLineMrp(q, list, line);
  }
}

/**
 * New prices for an ACTIVE list (0044, 0045): a DRAFT copy from `validFrom` (today or later, after the list's first
 * day, not after its last day) with the list's customer, currency, last day and active lines. The copy is edited and
 * submitted like any list; when it is approved, this list ends the day before `validFrom`. Until then this list keeps
 * pricing, so there is never a day without a price.
 */
export async function supersedePriceList(auth: AuthContext, id: string, input: SupersedePriceListRequest): Promise<PriceListDto> {
  const row = await withTransaction(txContext(auth, `Price list: new prices ${input.code} from ${input.validFrom}`), async (tx) => {
    const list = await lockedList(tx, auth.companyId, id);
    if (list.status !== 'ACTIVE') throw new AppError('INVALID_TRANSITION', `Price list ${list.code} is ${list.status}; edit it instead of copying it`);
    if (!list.isActive) throw new AppError('VALIDATION_FAILED', 'The price list is not active');
    refuseBackdated(input.validFrom, companyToday());
    if (input.validFrom <= list.validFrom) {
      throw new AppError('VALIDATION_FAILED', `The new list must start after ${list.validFrom}`, { field: 'validFrom' });
    }
    if (list.validTo !== null && input.validFrom > list.validTo) {
      throw new AppError('VALIDATION_FAILED', `This list ends on ${list.validTo}; create a new list for later days`, { field: 'validFrom' });
    }
    const created = await repo.insertPriceList(tx, {
      code: input.code,
      name: input.name,
      customerId: list.customerId,
      currency: list.currency,
      validFrom: input.validFrom,
      validTo: list.validTo,
      status: 'DRAFT',
      supersedesId: list.id,
    });
    await recordInitialStatus(tx, PriceListMoves, { entityId: created.id, to: 'DRAFT', actor: auth });
    for (const line of await repo.priceListLinesOf(tx, id)) {
      if (line.isActive) await repo.insertPriceListLine(tx, { priceListId: created.id, itemId: line.itemId, uomId: line.uomId, unitPrice: line.unitPrice });
    }
    return created;
  });
  return getPriceList(auth, row.id);
}

// ---------------------------------------------------------------- approval (0045)

/** DRAFT → PENDING_APPROVAL and start the PRICE_LIST approval. */
export async function submitPriceList(auth: AuthContext, id: string): Promise<PriceListDto> {
  await withTransaction(txContext(auth, 'Price list: submitted for approval'), async (tx) => {
    const list = await lockedList(tx, auth.companyId, id);
    if (list.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', `Price list ${list.code} is ${list.status}, not DRAFT`);
    if (!list.isActive) throw new AppError('VALIDATION_FAILED', 'The price list is not active');
    refuseBackdated(list.validFrom, companyToday());
    const lines = (await repo.priceListLinesOf(tx, id)).filter((l) => l.isActive);
    if (lines.length === 0) throw new AppError('VALIDATION_FAILED', 'Add at least one price before submitting the list');
    await assertNoOverlap(tx, auth.companyId, {
      customerId: list.customerId,
      currency: list.currency,
      validFrom: list.validFrom,
      validTo: list.validTo,
      excludeId: id,
      alsoExcludeId: list.supersedesId,
    });
    await assertListWithinMrp(tx, list);
    await repo.updatePriceList(tx, id, { submittedBy: auth.userId });
    await transition(tx, PriceListMoves, { entityId: id, to: 'PENDING_APPROVAL', actor: auth });
    await startApproval(tx, auth, { docType: PRICE_LIST_DOC_TYPE, docTable: PRICE_LIST_TABLE, docId: id, docNo: list.code, value: { measure: 'NONE' } });
  });
  return getPriceList(auth, id);
}

async function lockPendingList(tx: Tx, actor: Actor, id: string): Promise<repo.PriceListRow> {
  const list = await lockedList(tx, actor.companyId, id);
  if (list.status !== 'PENDING_APPROVAL') throw new AppError('INVALID_TRANSITION', `Price list ${list.code} is ${list.status}, not PENDING_APPROVAL`);
  return list;
}

registerApprovalHandler(PRICE_LIST_DOC_TYPE, {
  // Rule 9: whoever created or submitted the list does not approve it (the engine already refuses the submitter).
  async assertMayApprove(tx, approval, actor) {
    const list = found(await repo.findPriceList(tx, actor.companyId, approval.docId), 'Price list');
    if (list.createdBy === actor.userId || list.submittedBy === actor.userId) {
      throw new AppError('SEGREGATION_OF_DUTIES', 'Whoever created or submitted a price list cannot approve it', { priceListId: list.id });
    }
  },
  async onApproved(tx, approval, actor) {
    const list = await lockPendingList(tx, actor, approval.docId);
    const today = companyToday();
    if (list.validFrom < today) {
      throw new AppError('PRICE_LIST_BACKDATED', `Price list ${list.code} starts on ${list.validFrom}, before today; reject it so its first day can be moved`, {
        validFrom: list.validFrom,
        today,
      });
    }
    // New prices: the list it replaces ends the day before (only now, so prices never have a gap).
    if (list.supersedesId) {
      const old = await lockedList(tx, actor.companyId, list.supersedesId);
      const covers = old.validTo === null || old.validTo >= list.validFrom;
      if (old.status === 'ACTIVE' && old.isActive && covers && old.validFrom < list.validFrom) {
        await repo.updatePriceList(tx, old.id, { validTo: addDays(list.validFrom, -1) });
      }
    }
    await assertNoOverlap(tx, actor.companyId, { customerId: list.customerId, currency: list.currency, validFrom: list.validFrom, validTo: list.validTo, excludeId: list.id });
    await assertListWithinMrp(tx, list);
    await transition(tx, PriceListMoves, { entityId: list.id, to: 'ACTIVE', actor });
  },
  async onRejected(tx, approval, actor, reason) {
    const list = await lockPendingList(tx, actor, approval.docId);
    await transition(tx, PriceListMoves, { entityId: list.id, to: 'DRAFT', actor, reason });
  },
});

// ---------------------------------------------------------------- lookup

/**
 * The price of an item in a unit on a day (default today): the customer's own ACTIVE list first, then the general
 * list. Exported for the sales module (quotations, orders). PRICE_NOT_FOUND (404) when neither has one;
 * PRICE_ABOVE_MRP (422) when the MRP in effect that day is lower than the price (an MRP recorded after approval).
 */
export async function priceOn(q: Queryable, auth: AuthContext, input: PriceLookupQuery): Promise<PriceLookupDto> {
  const on = input.on ?? companyToday();
  if (input.customerId) await assertReference(q, 'master.customers', auth.companyId, input.customerId, 'Customer', { allowInactive: true });
  const row = await repo.priceOn(q, auth.companyId, { customerId: input.customerId ?? null, itemId: input.itemId, uomId: input.uomId, currency: input.currency, on });
  if (!row) {
    throw new AppError('PRICE_NOT_FOUND', `No active ${input.currency} price for this item and unit on ${on}`, {
      customerId: input.customerId ?? null,
      itemId: input.itemId,
      uomId: input.uomId,
      currency: input.currency,
      on,
    });
  }
  const mrp = await checkMrp(q, { itemId: input.itemId, uomId: input.uomId, currency: input.currency, unitPrice: row.unitPrice, from: on, to: on });
  return {
    on,
    itemId: input.itemId,
    uomId: input.uomId,
    currency: input.currency,
    unitPrice: row.unitPrice,
    source: row.customerId === null ? 'GENERAL' : 'CUSTOMER',
    priceListId: row.priceListId,
    priceListCode: row.priceListCode,
    priceListLineId: row.lineId,
    validFrom: row.validFrom,
    validTo: row.validTo,
    mrp: mrp.ceiling,
    mrpWarning: mrp.warning,
  };
}
export async function lookupPrice(auth: AuthContext, input: PriceLookupQuery): Promise<PriceLookupDto> {
  return priceOn(db, auth, input);
}
