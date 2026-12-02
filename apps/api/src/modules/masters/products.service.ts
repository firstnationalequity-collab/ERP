// Products (decision M2 Q1): an FG item with its regulatory data, managed with master.product.manage.
// Setting or changing registration no., artwork version or quality-agreement date needs, in the same request,
// a countersign by a holder of qa.product.countersign who is not the editor. The signature is stored on the
// product in the same transaction (DB guard master.require_product_countersign checks it at commit).
// MRP (0045; agent default 30-11-2026, PENDING OWNER): the DRAP-notified MRP per pack from a day, insert-only,
// countersigned the same way (DB guard master.guard_product_mrp); it caps every PKR price (catalog.checkMrp).
import { Decimal } from 'decimal.js';
import { eq } from 'drizzle-orm';
import {
  ProductRegulatedFields,
  type CreateProductRequest,
  type MasterListQuery,
  type Page,
  type PermissionKey,
  type PriceListStatus,
  type ProductDto,
  type ProductMrpDto,
  type RecordProductMrpRequest,
  type RecordProductMrpResult,
  type UpdateProductRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { products } from '../../db/schema/masters';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { permissionKeysForUser } from '../../core/auth/auth.repo';
import { recordSignature, verifyWitness, type SignatureProof } from '../../core/esign/esign.service';
import * as repo from './masters.repo';
import { applyCountersign, assertReference, found, page, paging, sent, stamped, verifyCountersign } from './common';

const COUNTERSIGN_KEY: PermissionKey = 'qa.product.countersign';

function mrpDto(r: repo.ProductMrpRow): ProductMrpDto {
  return {
    id: r.id,
    productId: r.productId,
    uomId: r.uomId,
    mrp: r.mrp,
    effectiveFrom: r.effectiveFrom,
    notificationRef: r.notificationRef,
    reason: r.reason,
    countersignEsignId: r.countersignEsignId,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  };
}

function toDto(row: repo.ProductListRow, mrp: repo.ProductMrpRow | null): ProductDto {
  return { ...stamped(row.p), itemCode: row.itemCode, itemName: row.itemName, mrp: mrp ? mrpDto(mrp) : null };
}

/** Each product with the MRP in effect today (null = none recorded). */
async function withMrps(q: Queryable, rows: repo.ProductListRow[]): Promise<ProductDto[]> {
  const mrps = await repo.mrpsInEffect(q, rows.map((r) => r.p.id), companyToday());
  return rows.map((r) => toDto(r, mrps.find((m) => m.productId === r.p.id) ?? null));
}

async function countersignProduct(tx: Tx, productId: string, proof: SignatureProof | undefined, fields: string[]): Promise<void> {
  await applyCountersign(tx, proof, { table: 'master.products', id: productId }, COUNTERSIGN_KEY,
    `Changing ${fields.join(', ')} needs a QA countersign (${COUNTERSIGN_KEY})`, fields);
}

export async function listProducts(auth: AuthContext, query: MasterListQuery): Promise<Page<ProductDto>> {
  const where = repo.listWhere(
    products.companyId,
    {
      ...query,
      search: undefined,
      searchCols: [],
      activeCol: products.isActive,
      extra: [query.customerId ? eq(products.customerId, query.customerId) : undefined, query.search ? repo.productSearch(query.search) : undefined],
    },
    auth.companyId,
  );
  const rows = await repo.listProducts(db, where, paging(query));
  return page(await withMrps(db, rows), await repo.countWhere(db, products, where), query);
}

export async function getProduct(auth: AuthContext, id: string): Promise<ProductDto> {
  const [dto] = await withMrps(db, [found(await repo.findProduct(db, auth.companyId, id), 'Product')]);
  if (!dto) throw new AppError('NOT_FOUND', 'Product not found');
  return dto;
}

export async function createProduct(auth: AuthContext, input: CreateProductRequest, meta: RequestMeta): Promise<ProductDto> {
  const { countersign, ...fields } = input;
  const proof = await verifyCountersign(auth, countersign, meta);
  const id = await withTransaction(txContext(auth, countersign ? `countersigned: ${countersign.reason}` : undefined), async (tx) => {
    const item = found(await repo.findItem(tx, auth.companyId, fields.itemId), 'Item');
    if (!item.isActive) throw new AppError('VALIDATION_FAILED', 'The item is not active', { field: 'itemId' });
    if (item.type !== 'FG') throw new AppError('VALIDATION_FAILED', 'A product must be a finished-goods (FG) item', { field: 'itemId' });
    if (fields.customerId) await assertReference(tx, 'master.customers', auth.companyId, fields.customerId, 'Customer');
    const row = await repo.insertProduct(tx, {
      itemId: fields.itemId,
      customerId: fields.customerId ?? null,
      registrationNo: fields.registrationNo ?? null,
      hsCode: fields.hsCode ?? null,
      fbrUom: fields.fbrUom ?? null,
      artworkVersion: fields.artworkVersion ?? null,
      qualityAgreementSignedOn: fields.qualityAgreementSignedOn ?? null,
    });
    const regulated = ProductRegulatedFields.filter((f) => (fields[f] ?? null) !== null);
    if (regulated.length > 0) await countersignProduct(tx, row.id, proof, regulated);
    return row.id;
  });
  return getProduct(auth, id);
}

export async function updateProduct(auth: AuthContext, id: string, input: UpdateProductRequest, meta: RequestMeta): Promise<ProductDto> {
  const { countersign, ...fields } = input;
  const proof = await verifyCountersign(auth, countersign, meta);
  await withTransaction(txContext(auth, countersign ? `countersigned: ${countersign.reason}` : undefined), async (tx) => {
    const current = found(await repo.findProduct(tx, auth.companyId, id, true), 'Product').p;
    const changes = sent(fields);
    if (changes.customerId && changes.customerId !== current.customerId) {
      await assertReference(tx, 'master.customers', auth.companyId, changes.customerId, 'Customer');
    }
    const regulated = ProductRegulatedFields.filter((f) => f in changes && (changes[f] ?? null) !== (current[f] ?? null));
    await repo.updateProduct(tx, id, changes);
    if (regulated.length > 0) await countersignProduct(tx, id, proof, regulated);
  });
  return getProduct(auth, id);
}

// ---------------------------------------------------------------- MRP (0045)

/** The countersign subject; the DB compares it with master.mrp_subject(). */
export function mrpSubject(productId: string, uomId: string, mrp: string, effectiveFrom: string): string {
  return `MRP product ${productId} unit ${uomId} PKR ${new Decimal(mrp).toFixed(2)} from ${effectiveFrom}`;
}

/** Newest first. */
export async function listProductMrps(auth: AuthContext, productId: string): Promise<ProductMrpDto[]> {
  found(await repo.findProduct(db, auth.companyId, productId), 'Product');
  return (await repo.productMrpsOf(db, productId)).map(mrpDto);
}

/**
 * Record the DRAP-notified MRP of a product (PKR per pack = uomId) from a day. Today or later, except the product's
 * first MRP (capturing the MRP already notified). Needs a countersign by another person holding
 * qa.product.countersign. Returns the approved or waiting prices that are above it from that day on: lookups refuse
 * them (PRICE_ABOVE_MRP), so Sales puts new prices on a new list.
 */
export async function recordProductMrp(
  auth: AuthContext,
  productId: string,
  input: RecordProductMrpRequest,
  meta: RequestMeta,
): Promise<RecordProductMrpResult> {
  const mrp = new Decimal(input.mrp).toFixed(2);
  if (!input.countersign) {
    throw new AppError('COUNTERSIGN_REQUIRED', `Recording an MRP needs a QA countersign (${COUNTERSIGN_KEY})`, { permission: COUNTERSIGN_KEY });
  }
  if (input.countersign.meaning !== 'APPROVED') throw new AppError('ESIGN_FAILED', 'A countersign must have the meaning APPROVED');
  const proof = await verifyWitness(auth, input.countersign, meta, mrpSubject(productId, input.uomId, mrp, input.effectiveFrom));
  return withTransaction(txContext(auth, `MRP ${mrp} from ${input.effectiveFrom} (${input.notificationRef}): ${input.reason}`), async (tx) => {
    const product = found(await repo.findProduct(tx, auth.companyId, productId, true), 'Product');
    await assertReference(tx, 'master.uoms', auth.companyId, input.uomId, 'Unit of measure');
    const today = companyToday();
    if (input.effectiveFrom < today && (await repo.productHasMrp(tx, productId))) {
      throw new AppError('MRP_BACKDATED', 'A new MRP takes effect today or later; only the first MRP of a product may start earlier', {
        field: 'effectiveFrom',
        effectiveFrom: input.effectiveFrom,
        today,
      });
    }
    if (!(await permissionKeysForUser(tx, proof.userId)).includes(COUNTERSIGN_KEY)) {
      throw new AppError('FORBIDDEN', `The countersigner does not hold ${COUNTERSIGN_KEY}`, { permission: COUNTERSIGN_KEY });
    }
    const signature = await recordSignature(tx, proof, { table: 'master.products', id: productId }, ['APPROVED']);
    const row = await repo.insertProductMrp(tx, {
      productId,
      uomId: input.uomId,
      mrp,
      effectiveFrom: input.effectiveFrom,
      notificationRef: input.notificationRef,
      reason: input.reason,
      countersignEsignId: signature.id,
    });
    const above = await repo.pricesAboveMrp(tx, auth.companyId, product.p.itemId, input.effectiveFrom < today ? today : input.effectiveFrom);
    return {
      mrp: mrpDto(row),
      pricesAbove: above.map((a) => ({
        priceListId: a.price_list_id,
        priceListCode: a.code,
        priceListStatus: a.status as PriceListStatus,
        lineId: a.line_id,
        uomId: a.uom_id,
        unitPrice: a.unit_price,
        mrpCeiling: new Decimal(a.ceiling).toFixed(6),
      })),
    };
  });
}
