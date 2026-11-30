// Simple masters: tax codes (fin.master.manage), UoM / categories / conversions (master.item.manage; items: items.service),
// warehouses / locations (master.location.manage), price lists (master.price.manage). Reads: master.view.
// Masters are never deleted; they are deactivated (DB: core.forbid_delete). Permission keys are checked in
// the routes; references to other masters must exist and be active.
import { eq } from 'drizzle-orm';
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
  LocationDto,
  MasterListQuery,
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
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { addDays, companyToday } from '../../core/dates';
import {
  itemCategories,
  locations,
  priceLists,
  taxCodes,
  uomConversions,
  uoms,
  warehouses,
} from '../../db/schema/masters';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import * as repo from './masters.repo';
import { assertReference, found, page, paging, sent, setActive, stamped } from './common';

/** Masters with an is_active flag, by URL resource name. */
export const ACTIVE_FLAG_MASTERS = {
  'tax-codes': { entity: 'master.tax_codes', label: 'Tax code' },
  uoms: { entity: 'master.uoms', label: 'Unit of measure' },
  'item-categories': { entity: 'master.item_categories', label: 'Item category' },
  'uom-conversions': { entity: 'master.uom_conversions', label: 'Unit conversion' },
  warehouses: { entity: 'master.warehouses', label: 'Warehouse' },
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
export async function createUom(auth: AuthContext, input: CreateUomRequest): Promise<UomDto> {
  return stamped(await withTransaction(txContext(auth), (tx) => repo.insertUom(tx, input)));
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
export async function createConversion(auth: AuthContext, input: CreateConversionRequest): Promise<ConversionDto> {
  const row = await withTransaction(txContext(auth), async (tx) => {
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
export async function createWarehouse(auth: AuthContext, input: CreateWarehouseRequest): Promise<WarehouseDto> {
  return stamped(await withTransaction(txContext(auth), (tx) => repo.insertWarehouse(tx, input)));
}
export async function updateWarehouse(auth: AuthContext, id: string, input: UpdateWarehouseRequest): Promise<WarehouseDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findWarehouse(tx, auth.companyId, id), 'Warehouse');
    await repo.updateWarehouse(tx, id, sent(input));
  });
  return getWarehouse(auth, id);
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
export async function createLocation(auth: AuthContext, input: CreateLocationRequest): Promise<LocationDto> {
  const row = await withTransaction(txContext(auth), async (tx) => {
    await assertReference(tx, 'master.warehouses', auth.companyId, input.warehouseId, 'Warehouse');
    return repo.insertLocation(tx, input);
  });
  return stamped(row);
}
export async function updateLocation(auth: AuthContext, id: string, input: UpdateLocationRequest): Promise<LocationDto> {
  await withTransaction(txContext(auth), async (tx) => {
    found(await repo.findLocation(tx, auth.companyId, id), 'Location');
    await repo.updateLocation(tx, id, sent(input));
  });
  return getLocation(auth, id);
}

// ---------------------------------------------------------------- price lists

function priceListLineDto(row: repo.PriceListLineRow): PriceListLineDto {
  return stamped(row);
}

export async function listPriceLists(auth: AuthContext, query: MasterListQuery): Promise<Page<PriceListDto>> {
  const where = repo.listWhere(
    priceLists.companyId,
    {
      ...query,
      searchCols: [priceLists.code, priceLists.name],
      activeCol: priceLists.isActive,
      extra: [query.customerId ? eq(priceLists.customerId, query.customerId) : undefined],
    },
    auth.companyId,
  );
  const rows = await repo.listPriceLists(db, where, paging(query));
  return page(rows.map(stamped), await repo.countWhere(db, priceLists, where), query);
}
export async function getPriceList(auth: AuthContext, id: string): Promise<PriceListDto> {
  const row = found(await repo.findPriceList(db, auth.companyId, id), 'Price list');
  return { ...stamped(row), lines: (await repo.priceListLinesOf(db, id)).map(priceListLineDto) };
}
// A day that has passed keeps its prices (0044; agent default 30-11-2026, PENDING OWNER). A list whose first day is
// before today is "in force": customer, currency, first day, active switch and lines are fixed; its last day may move
// but not to before yesterday. New prices go on a new list (supersedePriceList). The DB re-checks
// (master.guard_price_list_history / guard_price_line_history, price_lists_no_overlap).

/** The list has been in force on a day before `today`. */
function inForce(list: repo.PriceListRow, today: string): boolean {
  return list.validFrom < today;
}
function refuseInForce(list: repo.PriceListRow, what: string): never {
  throw new AppError('PRICE_LIST_IN_FORCE', `Price list ${list.code} has been in force since ${list.validFrom}: ${what}`, {
    priceListId: list.id,
    validFrom: list.validFrom,
  });
}
function refuseBackdated(validFrom: string, today: string): void {
  if (validFrom < today) {
    throw new AppError('PRICE_LIST_BACKDATED', 'A price list cannot start before today', { field: 'validFrom', validFrom, today });
  }
}
async function assertNoOverlap(
  q: Queryable,
  companyId: string,
  v: { customerId: string | null; currency: string; validFrom: string; validTo: string | null; excludeId?: string },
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

export async function createPriceList(auth: AuthContext, input: CreatePriceListRequest): Promise<PriceListDto> {
  const row = await withTransaction(txContext(auth), async (tx) => {
    refuseBackdated(input.validFrom, companyToday());
    if (input.customerId) await assertReference(tx, 'master.customers', auth.companyId, input.customerId, 'Customer');
    const v = { customerId: input.customerId ?? null, currency: input.currency ?? 'PKR', validFrom: input.validFrom, validTo: input.validTo ?? null };
    await assertNoOverlap(tx, auth.companyId, v);
    return repo.insertPriceList(tx, { code: input.code, name: input.name, ...v });
  });
  return getPriceList(auth, row.id);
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
    if (inForce(list, today)) {
      if (next.customerId !== list.customerId || next.currency !== list.currency || next.validFrom !== list.validFrom) {
        refuseInForce(list, 'its customer, currency and first day are fixed');
      }
      const yesterday = addDays(today, -1);
      if (next.validTo !== list.validTo && ((list.validTo !== null && list.validTo < yesterday) || (next.validTo !== null && next.validTo < yesterday))) {
        refuseInForce(list, `it cannot end before ${yesterday} (a day that has passed keeps its prices)`);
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
    if (list.isActive) await assertNoOverlap(tx, auth.companyId, { ...next, excludeId: id });
    await repo.updatePriceList(tx, id, changes);
  });
  return getPriceList(auth, id);
}
export async function addPriceListLine(auth: AuthContext, priceListId: string, input: CreatePriceListLineRequest): Promise<PriceListLineDto> {
  const row = await withTransaction(txContext(auth), async (tx) => {
    const list = await lockedList(tx, auth.companyId, priceListId);
    if (!list.isActive) throw new AppError('VALIDATION_FAILED', 'The price list is not active');
    if (inForce(list, companyToday())) refuseInForce(list, 'put new prices on a new list (supersede)');
    await assertReference(tx, 'master.items', auth.companyId, input.itemId, 'Item');
    await assertReference(tx, 'master.uoms', auth.companyId, input.uomId, 'Unit of measure');
    return repo.insertPriceListLine(tx, { priceListId, ...input });
  });
  return priceListLineDto(row);
}
export async function updatePriceListLine(auth: AuthContext, lineId: string, input: UpdatePriceListLineRequest): Promise<PriceListLineDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const line = found(await repo.findPriceListLine(tx, auth.companyId, lineId), 'Price list line');
    const list = await lockedList(tx, auth.companyId, line.priceListId);
    if (inForce(list, companyToday())) refuseInForce(list, 'put new prices on a new list (supersede)');
    if (!line.isActive) throw new AppError('VALIDATION_FAILED', 'The price list line is not active');
    await repo.updatePriceListLine(tx, lineId, input);
  });
  return priceListLineDto(found(await repo.findPriceListLine(db, auth.companyId, lineId), 'Price list line'));
}

/** Price lists and lines: activating or deactivating is refused once the list is in force; an activated list must not overlap. */
async function assertPriceActiveChange(tx: Tx, companyId: string, resource: 'price-lists' | 'price-list-lines', id: string, active: boolean): Promise<void> {
  const listId = resource === 'price-lists' ? id : (await repo.findPriceListLine(tx, companyId, id))?.priceListId;
  if (!listId) return; // setActive reports NOT_FOUND
  const list = await lockedList(tx, companyId, listId);
  if (inForce(list, companyToday())) refuseInForce(list, resource === 'price-lists' ? 'end it with its last day instead' : 'put new prices on a new list (supersede)');
  if (resource === 'price-lists' && active && !list.isActive) {
    await assertNoOverlap(tx, companyId, { customerId: list.customerId, currency: list.currency, validFrom: list.validFrom, validTo: list.validTo, excludeId: id });
  }
}

/**
 * New prices for a list (0044): ends `id` on the day before `validFrom` (today or later, after its first day, not after
 * its last day) and starts a new list from `validFrom` with the same customer, currency and last day and a copy of its
 * active lines, which can then be edited until the new list's first day has passed.
 */
export async function supersedePriceList(auth: AuthContext, id: string, input: SupersedePriceListRequest): Promise<PriceListDto> {
  const row = await withTransaction(txContext(auth, `Price list: superseded by ${input.code} from ${input.validFrom}`), async (tx) => {
    const list = await lockedList(tx, auth.companyId, id);
    if (!list.isActive) throw new AppError('VALIDATION_FAILED', 'The price list is not active');
    refuseBackdated(input.validFrom, companyToday());
    if (input.validFrom <= list.validFrom) {
      throw new AppError('VALIDATION_FAILED', `The new list must start after ${list.validFrom}; edit this list instead`, { field: 'validFrom' });
    }
    if (list.validTo !== null && input.validFrom > list.validTo) {
      throw new AppError('VALIDATION_FAILED', `This list ends on ${list.validTo}; create a new list for later days`, { field: 'validFrom' });
    }
    await repo.updatePriceList(tx, id, { validTo: addDays(input.validFrom, -1) });
    const created = await repo.insertPriceList(tx, {
      code: input.code,
      name: input.name,
      customerId: list.customerId,
      currency: list.currency,
      validFrom: input.validFrom,
      validTo: list.validTo,
    });
    for (const line of await repo.priceListLinesOf(tx, id)) {
      if (line.isActive) await repo.insertPriceListLine(tx, { priceListId: created.id, itemId: line.itemId, uomId: line.uomId, unitPrice: line.unitPrice });
    }
    return created;
  });
  return getPriceList(auth, row.id);
}

/**
 * The price of an item in a unit on a day (default today): the customer's own active list first, then the general
 * list. Exported for the sales module (quotations, orders). PRICE_NOT_FOUND (404) when neither has one.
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
  };
}
export async function lookupPrice(auth: AuthContext, input: PriceLookupQuery): Promise<PriceLookupDto> {
  return priceOn(db, auth, input);
}
