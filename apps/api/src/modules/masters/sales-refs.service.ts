// Master data the sales module needs, exported so modules/sales never reads master tables itself
// (CLAUDE.md "Modules talk to each other only through exported service functions"). Run inside the caller's
// query or transaction; no permission checks here (the calling module's route did them).
import { and, asc, desc, eq, ilike, inArray, isNull, or } from 'drizzle-orm';
import type { PartyStatus } from '@albert/shared';
import type { Queryable } from '../../db/client';
import { AppError } from '../../core/errors';
import { customerAddresses, customers, items, locations, priceLists, products, uomConversions, uoms } from '../../db/schema/masters';

export interface SalesCustomerRef {
  id: string;
  code: string;
  name: string;
  status: PartyStatus;
  creditLimit: string;
  paymentTermsDays: number;
  isTollCustomer: boolean;
  ntn: string | null;
  strn: string | null;
  cnic: string | null;
}

export async function salesCustomers(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, SalesCustomerRef>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await q
    .select({
      id: customers.id,
      code: customers.code,
      name: customers.name,
      status: customers.status,
      creditLimit: customers.creditLimit,
      paymentTermsDays: customers.paymentTermsDays,
      isTollCustomer: customers.isTollCustomer,
      ntn: customers.ntn,
      strn: customers.strn,
      cnic: customers.cnic,
    })
    .from(customers)
    .where(and(eq(customers.companyId, companyId), inArray(customers.id, unique)));
  return new Map(rows.map((r) => [r.id, r]));
}

/** The customer of a sales document: must exist and be ACTIVE (CUSTOMER_NOT_ACTIVE). */
export async function assertSalesCustomer(q: Queryable, companyId: string, customerId: string): Promise<SalesCustomerRef> {
  const c = (await salesCustomers(q, companyId, [customerId])).get(customerId);
  if (!c) throw new AppError('VALIDATION_FAILED', 'Customer does not exist', { field: 'customerId', id: customerId });
  if (c.status !== 'ACTIVE') throw new AppError('CUSTOMER_NOT_ACTIVE', `Customer ${c.code} is not active`, { customerId });
  return c;
}

export interface SalesProductRef {
  itemId: string;
  code: string;
  name: string;
  baseUomId: string;
  taxCodeId: string | null;
  /** Item ACTIVE and product record active. */
  active: boolean;
  /** A contract (toll) product belongs to this customer; null = own product. */
  customerId: string | null;
  qualityAgreementSignedOn: string | null;
  hsCode: string | null;
  fbrUom: string | null;
}

/** Products (FG items with a product record) by item id. */
export async function salesProducts(q: Queryable, companyId: string, itemIds: string[]): Promise<Map<string, SalesProductRef>> {
  const unique = [...new Set(itemIds)];
  if (unique.length === 0) return new Map();
  const rows = await q
    .select({
      itemId: items.id,
      code: items.code,
      name: items.name,
      baseUomId: items.baseUomId,
      taxCodeId: items.taxCodeId,
      itemStatus: items.status,
      productActive: products.isActive,
      customerId: products.customerId,
      qualityAgreementSignedOn: products.qualityAgreementSignedOn,
      hsCode: products.hsCode,
      fbrUom: products.fbrUom,
    })
    .from(products)
    .innerJoin(items, eq(items.id, products.itemId))
    .where(and(eq(products.companyId, companyId), inArray(products.itemId, unique)));
  return new Map(
    rows.map((r) => [
      r.itemId,
      {
        itemId: r.itemId,
        code: r.code,
        name: r.name,
        baseUomId: r.baseUomId,
        taxCodeId: r.taxCodeId,
        active: r.itemStatus === 'ACTIVE' && r.productActive,
        customerId: r.customerId,
        qualityAgreementSignedOn: r.qualityAgreementSignedOn,
        hsCode: r.hsCode,
        fbrUom: r.fbrUom,
      },
    ]),
  );
}

/**
 * M5 task 5 (0051, agent default PENDING OWNER): a contract (toll) product is quoted or ordered only under a quality
 * agreement signed (QA-countersigned date on the product) on or before `on`, the document's date
 * (QUALITY_AGREEMENT_REQUIRED). Own products are not affected. The DB re-checks (sales.assert_quality_agreement).
 */
export function assertQualityAgreements(products: Iterable<SalesProductRef>, on: string): void {
  for (const p of products) {
    if (p.customerId === null) continue;
    if (p.qualityAgreementSignedOn === null || p.qualityAgreementSignedOn > on) {
      throw new AppError(
        'QUALITY_AGREEMENT_REQUIRED',
        p.qualityAgreementSignedOn === null
          ? `${p.code} is a contract product with no signed quality agreement`
          : `${p.code} is a contract product whose quality agreement was signed on ${p.qualityAgreementSignedOn}, after ${on}`,
        { itemId: p.itemId, itemCode: p.code, qualityAgreementSignedOn: p.qualityAgreementSignedOn, on },
      );
    }
  }
}

/** assertQualityAgreements for items already on a document (status moves after DRAFT). */
export async function assertQualityAgreementsOf(q: Queryable, companyId: string, itemIds: string[], on: string): Promise<void> {
  assertQualityAgreements((await salesProducts(q, companyId, itemIds)).values(), on);
}

/**
 * Items on a quotation or order: each an active product; a contract (toll) product only for its own customer
 * (VALIDATION_FAILED) and, with `on`, only under a quality agreement signed by then (QUALITY_AGREEMENT_REQUIRED).
 * The DB re-checks (sales.assert_item_quotable, sales.assert_quality_agreement).
 */
export async function assertSalesProducts(
  q: Queryable,
  companyId: string,
  customerId: string,
  itemIds: string[],
  on?: string,
): Promise<Map<string, SalesProductRef>> {
  const found = await salesProducts(q, companyId, itemIds);
  for (const itemId of new Set(itemIds)) {
    const p = found.get(itemId);
    if (!p) throw new AppError('VALIDATION_FAILED', 'The item is not a product', { field: 'itemId', id: itemId });
    if (!p.active) throw new AppError('VALIDATION_FAILED', `${p.code} is not an active product`, { field: 'itemId', id: itemId });
    if (p.customerId !== null && p.customerId !== customerId) {
      throw new AppError('VALIDATION_FAILED', `${p.code} is a contract product of another customer`, { field: 'itemId', id: itemId });
    }
  }
  if (on !== undefined) assertQualityAgreements(found.values(), on);
  return found;
}

export async function uomCodes(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await q.select({ id: uoms.id, code: uoms.code }).from(uoms).where(and(eq(uoms.companyId, companyId), inArray(uoms.id, unique)));
  return new Map(rows.map((r) => [r.id, r.code]));
}

/**
 * A sales unit must be the product's base unit or linked to it by an active conversion (item-specific or general),
 * so an order in that unit can later be dispatched in base units (VALIDATION_FAILED).
 */
export async function assertSalesUnit(q: Queryable, companyId: string, product: SalesProductRef, uomId: string): Promise<void> {
  if (uomId === product.baseUomId) return;
  const [link] = await q
    .select({ id: uomConversions.id })
    .from(uomConversions)
    .where(
      and(
        eq(uomConversions.companyId, companyId),
        eq(uomConversions.isActive, true),
        or(isNull(uomConversions.itemId), eq(uomConversions.itemId, product.itemId)),
        or(
          and(eq(uomConversions.fromUomId, uomId), eq(uomConversions.toUomId, product.baseUomId)),
          and(eq(uomConversions.fromUomId, product.baseUomId), eq(uomConversions.toUomId, uomId)),
        ),
      ),
    )
    .limit(1);
  if (!link) {
    throw new AppError('VALIDATION_FAILED', `No unit conversion links this unit to ${product.code}'s base unit`, { field: 'uomId', id: uomId });
  }
}

/** Price list codes by id (for showing where a quoted list price came from). */
export async function priceListCodes(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await q
    .select({ id: priceLists.id, code: priceLists.code })
    .from(priceLists)
    .where(and(eq(priceLists.companyId, companyId), inArray(priceLists.id, unique)));
  return new Map(rows.map((r) => [r.id, r.code]));
}

async function activeAddresses(q: Queryable, companyId: string, customerId: string) {
  return q.select().from(customerAddresses)
    .where(and(eq(customerAddresses.companyId, companyId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.isActive, true)))
    .orderBy(desc(customerAddresses.isDefault), asc(customerAddresses.id));
}

export async function billingAddress(q: Queryable, companyId: string, customerId: string) {
  const rows = await activeAddresses(q, companyId, customerId);
  const row = rows.find((address) => address.type === 'BILLING') ?? rows.find((address) => address.type === 'SHIPPING');
  return row ? { province: row.province, address: [row.line1, row.line2, row.city, row.province].filter(Boolean).join(', ') } : null;
}

export async function deliveryAddress(q: Queryable, companyId: string, customerId: string): Promise<string | null> {
  const rows = await activeAddresses(q, companyId, customerId);
  const address = rows.find((row) => row.type === 'SHIPPING') ?? rows.find((row) => row.type === 'BILLING');
  return address ? [address.line1, address.line2, address.city, address.province].filter(Boolean).join(', ') : null;
}

export async function activeDeliveryLocations(q: Queryable, companyId: string) {
  return q.select({ id: locations.id, code: locations.code, name: locations.name, isReturnsArea: locations.isReturnsArea })
    .from(locations).where(and(eq(locations.companyId, companyId), eq(locations.isActive, true))).orderBy(asc(locations.code));
}

export async function matchingSalesCustomers(q: Queryable, companyId: string, search: string): Promise<string[]> {
  const pattern = `%${search}%`;
  const rows = await q.select({ id: customers.id }).from(customers)
    .where(and(eq(customers.companyId, companyId), or(ilike(customers.name, pattern), ilike(customers.code, pattern))));
  return rows.map((row) => row.id);
}
