// Production orders (batches): architecture §4 "Production order / batch", §6 potency, §7.7; build-plan M6 task 1; 0052.
//   (new) → PLANNED (Planner, prod.order.manage). The batch takes the product's APPROVED master formula; its batch
//   number comes from series BATCH (AP26-0001). Each formula line becomes a material line with the theoretical
//   quantity in the item's base unit: qty per batch × unit factor × batch size ÷ formula batch size, 4 decimals.
//   While PLANNED the batch may be changed (size, date, link, notes); it then follows the product's APPROVED formula
//   of that moment. Release, cancel and reservation: task 2.
//   Requirement (GET /:id/requirement): the potency-adjusted plan over today's free APPROVED stock, FEFO (potency.ts).
//   Own products use own stock only; a toll product uses its customer's stock first, then own stock (agent default,
//   verification list). Customers' stock is never used for another customer's or an own batch.
import { Decimal } from 'decimal.js';
import {
  BatchStatus,
  type CreateProductionOrderRequest,
  type MaterialRequirementDto,
  type Page,
  type ProductionOrderDto,
  type ProductionOrderListQuery,
  type ProductionRequirementDto,
  type UpdateProductionOrderRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { fefoCandidates, lotsByIds, type FefoCandidate } from '../../engines/inventory';
import { unitFactor } from '../masters/costing-refs.service';
import {
  approvedProductionFormula,
  productionFormula,
  productionItemNames,
  productionProduct,
  productionUomCodes,
  type ProductionFormulaRef,
  type ProductionProductRef,
} from '../masters/production-refs.service';
import { salesCustomers } from '../masters/sales-refs.service';
import { planRequirement, type RequirementLot, type RequirementMaterial } from './potency';
import * as repo from './production.repo';

export const PRODUCTION_ORDER_TABLE = 'prod.production_orders';
/** Number series doc type, e.g. AP26-0001 (seed). */
export const BATCH_SERIES = 'BATCH';
/** Reservations and stock movements name the batch with this document type. */
export const PROD_ORDER_DOC = 'PROD_ORDER';

export const ProductionOrderMoves = defineTransitions<BatchStatus>({
  entityTable: PRODUCTION_ORDER_TABLE,
  statuses: BatchStatus,
  moves: [{ from: null, to: 'PLANNED', permission: 'prod.order.manage' }],
});

const q4 = (d: Decimal) => d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

// ---------------------------------------------------------------- reads

export async function listProductionOrders(auth: AuthContext, query: ProductionOrderListQuery): Promise<Page<ProductionOrderDto>> {
  const { rows, total } = await repo.listOrders(
    db,
    auth.companyId,
    { status: query.status, search: query.search, productId: query.productId },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { items: await toDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getProductionOrder(auth: AuthContext, id: string): Promise<ProductionOrderDto> {
  const row = await repo.findOrder(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Production order not found');
  const [dto] = await toDtos(db, auth.companyId, [row]);
  if (!dto) throw new AppError('NOT_FOUND', 'Production order not found');
  return dto;
}

/** The material requirement of a PLANNED batch: a preview over today's free APPROVED stock (nothing is held). */
export async function getRequirement(auth: AuthContext, id: string): Promise<ProductionRequirementDto> {
  const row = await repo.findOrder(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Production order not found');
  const materials = await repo.materialsOf(db, [row.id]);
  const plan = await planOrder(db, auth.companyId, row, materials, companyToday());
  return { orderId: row.id, batchNo: row.batchNo, basis: 'PLAN', materials: plan };
}

// ---------------------------------------------------------------- writes

export async function createProductionOrder(auth: AuthContext, input: CreateProductionOrderRequest): Promise<ProductionOrderDto> {
  const id = await withTransaction(txContext(auth), async (tx) => {
    const product = await activeProduct(tx, auth.companyId, input.productId);
    const formula = await approvedFormula(tx, auth.companyId, product);
    const header = headerValues(formula, product, input);
    const order = await repo.insertOrder(tx, { ...header, batchNo: await nextDocNo(tx, BATCH_SERIES), productId: product.id });
    await recordInitialStatus(tx, ProductionOrderMoves, { entityId: order.id, to: 'PLANNED', actor: auth });
    await repo.replaceMaterials(tx, order.id, await materialLines(tx, auth.companyId, formula, header.batchSize));
    return order.id;
  });
  return getProductionOrder(auth, id);
}

/** Changes a PLANNED batch; it then follows the product's APPROVED formula of today. */
export async function updateProductionOrder(auth: AuthContext, id: string, input: UpdateProductionOrderRequest): Promise<ProductionOrderDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const order = await repo.lockOrder(tx, auth.companyId, id);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    if (order.status !== 'PLANNED') {
      throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; only a PLANNED batch is changed`, { status: order.status });
    }
    const product = await activeProduct(tx, auth.companyId, order.productId);
    const formula = await approvedFormula(tx, auth.companyId, product);
    const header = headerValues(formula, product, input);
    await repo.updateOrderHeader(tx, order.id, header);
    await repo.replaceMaterials(tx, order.id, await materialLines(tx, auth.companyId, formula, header.batchSize));
  });
  return getProductionOrder(auth, id);
}

// ---------------------------------------------------------------- internals

async function activeProduct(q: Queryable, companyId: string, productId: string): Promise<ProductionProductRef> {
  const product = await productionProduct(q, companyId, productId);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  if (!product.isActive || product.itemStatus !== 'ACTIVE') {
    throw new AppError('PRODUCT_NOT_ACTIVE', `Product ${product.code} is not active`, { productId });
  }
  return product;
}

async function approvedFormula(q: Queryable, companyId: string, product: ProductionProductRef): Promise<ProductionFormulaRef> {
  const formula = await approvedProductionFormula(q, companyId, product.id);
  if (!formula) {
    throw new AppError('FORMULA_NOT_APPROVED', `Product ${product.code} has no APPROVED master formula`, { productId: product.id });
  }
  if (formula.lines.length === 0) throw new AppError('FORMULA_NOT_APPROVED', `Product ${product.code}'s formula has no lines`);
  return formula;
}

function headerValues(formula: ProductionFormulaRef, product: ProductionProductRef, input: UpdateProductionOrderRequest): repo.OrderHeaderValues {
  if (input.plannedDate < companyToday()) {
    throw new AppError('VALIDATION_FAILED', 'The planned date cannot be in the past', { plannedDate: input.plannedDate });
  }
  return {
    formulaId: formula.id,
    batchSize: q4(new Decimal(input.batchSize ?? formula.batchSize)),
    batchUomId: formula.batchUomId,
    plannedDate: input.plannedDate,
    customerId: product.customerId,
    salesOrderLineId: input.salesOrderLineId ?? null,
    notes: input.notes ?? null,
  };
}

/** One line per formula line: the theoretical quantity in the item's base unit for this batch size. */
async function materialLines(q: Queryable, companyId: string, formula: ProductionFormulaRef, batchSize: string): Promise<repo.MaterialValues[]> {
  const scale = new Decimal(batchSize).div(formula.batchSize);
  const out: repo.MaterialValues[] = [];
  for (const l of formula.lines) {
    const factor = await unitFactor(q, companyId, l.itemId, l.uomId, l.baseUomId);
    if (factor === null) {
      throw new AppError('UNIT_NOT_CONVERTIBLE', `Formula line ${l.lineNo}: no unit conversion to the item's base unit`, { lineNo: l.lineNo, itemId: l.itemId });
    }
    const theoretical = q4(new Decimal(l.qtyPerBatch).times(factor).times(scale));
    if (new Decimal(theoretical).lte(0)) {
      throw new AppError('VALIDATION_FAILED', `Formula line ${l.lineNo}: the batch is too small (quantity rounds to 0)`, { lineNo: l.lineNo });
    }
    out.push({
      lineNo: l.lineNo,
      formulaLineId: l.id,
      itemId: l.itemId,
      uomId: l.baseUomId,
      theoreticalQty: theoretical,
      isApi: l.isApi,
      isFiller: l.isFiller,
      assayBasis: l.assayBasis,
    });
  }
  return out;
}

/** The lots a batch may use for an item, FEFO: a toll batch its customer's lots first, then own lots. */
async function usableLots(q: Queryable, companyId: string, order: repo.ProductionOrderRow, itemId: string, asOf: string): Promise<FefoCandidate[]> {
  const forDocument = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
  const own = await fefoCandidates(q, companyId, { itemId, purpose: 'ISSUE', asOf, ownerCustomerId: null, forDocument });
  if (order.customerId === null) return own;
  const customers = await fefoCandidates(q, companyId, { itemId, purpose: 'ISSUE', asOf, ownerCustomerId: order.customerId, forDocument });
  return [...customers, ...own];
}

/** The potency-adjusted plan of a batch's materials over the lots it may use today (planRequirement). */
export async function planOrder(
  q: Queryable,
  companyId: string,
  order: repo.ProductionOrderRow,
  materials: repo.ProductionOrderMaterialRow[],
  asOf: string,
): Promise<MaterialRequirementDto[]> {
  const candidates = new Map<string, FefoCandidate[]>();
  for (const itemId of new Set(materials.map((m) => m.itemId))) candidates.set(itemId, await usableLots(q, companyId, order, itemId, asOf));
  const lotIds = [...candidates.values()].flat().map((c) => c.lotId);
  const lots = await lotsByIds(q, companyId, lotIds);
  const lotsByItem = new Map<string, RequirementLot[]>();
  for (const [itemId, list] of candidates) {
    lotsByItem.set(
      itemId,
      list.map((c) => ({ lotId: c.lotId, lotNo: c.lotNo, available: c.available, assayPct: lots.get(c.lotId)?.assayPct ?? null, waterPct: lots.get(c.lotId)?.waterPct ?? null })),
    );
  }
  // How many filler base units one API base unit is (the API excess comes off the filler).
  const filler = materials.find((m) => m.isFiller);
  const factors = new Map<string, Decimal | null>();
  if (filler) {
    for (const m of materials.filter((x) => x.isApi)) factors.set(m.itemId, await unitFactor(q, companyId, m.itemId, m.uomId, filler.uomId));
  }
  const input: RequirementMaterial[] = materials.map((m) => ({
    materialId: m.id,
    itemId: m.itemId,
    theoreticalQty: m.theoreticalQty,
    isApi: m.isApi,
    isFiller: m.isFiller,
    assayBasis: m.assayBasis,
  }));
  const plan = planRequirement(input, lotsByItem, (apiItemId) => factors.get(apiItemId) ?? null);
  const names = await productionItemNames(q, companyId, materials.map((m) => m.itemId));
  const expiry = new Map([...candidates.values()].flat().map((c) => [c.lotId, c.expiryDate]));
  return plan.map((r, i) => {
    const m = materials[i]!;
    const n = names.get(m.itemId);
    return {
      materialId: m.id,
      lineNo: m.lineNo,
      itemCode: n?.code ?? '',
      itemName: n?.name ?? '',
      uomCode: n?.uomCode ?? '',
      isApi: m.isApi,
      isFiller: m.isFiller,
      assayBasis: m.assayBasis,
      theoreticalQty: r.theoreticalQty,
      adjustedQty: r.adjustedQty,
      lots: r.lots.map((l) => ({ ...l, expiryDate: expiry.get(l.lotId) ?? null })),
      shortQty: r.shortQty,
      lotsWithoutAssay: r.lotsWithoutAssay,
    };
  });
}

async function toDtos(q: Queryable, companyId: string, rows: repo.ProductionOrderRow[]): Promise<ProductionOrderDto[]> {
  if (rows.length === 0) return [];
  const materials = await repo.materialsOf(q, rows.map((r) => r.id));
  const itemNames = await productionItemNames(q, companyId, materials.map((m) => m.itemId));
  const uoms = await productionUomCodes(q, companyId, rows.map((r) => r.batchUomId));
  const customers = await salesCustomers(q, companyId, rows.flatMap((r) => (r.customerId ? [r.customerId] : [])));
  const users = await userNames(q, rows.flatMap((r) => [r.createdBy, ...(r.releasedBy ? [r.releasedBy] : [])]));
  const out: ProductionOrderDto[] = [];
  for (const r of rows) {
    const product = await productionProduct(q, companyId, r.productId);
    const formula = await productionFormula(q, companyId, r.formulaId);
    out.push({
      id: r.id,
      batchNo: r.batchNo,
      productId: r.productId,
      productCode: product?.code ?? '',
      productName: product?.name ?? '',
      formulaId: r.formulaId,
      formulaVersion: formula?.version ?? 0,
      batchSize: r.batchSize,
      batchUomCode: uoms.get(r.batchUomId) ?? '',
      plannedDate: r.plannedDate,
      customerId: r.customerId,
      customerName: r.customerId ? (customers.get(r.customerId)?.name ?? null) : null,
      salesOrderLineId: r.salesOrderLineId,
      notes: r.notes,
      status: r.status,
      createdBy: r.createdBy,
      createdByName: users.get(r.createdBy) ?? null,
      createdAt: r.createdAt.toISOString(),
      releasedBy: r.releasedBy,
      releasedAt: r.releasedAt ? r.releasedAt.toISOString() : null,
      materials: materials
        .filter((m) => m.orderId === r.id)
        .map((m) => {
          const n = itemNames.get(m.itemId);
          return {
            id: m.id,
            lineNo: m.lineNo,
            itemId: m.itemId,
            itemCode: n?.code ?? '',
            itemName: n?.name ?? '',
            uomCode: n?.uomCode ?? '',
            theoreticalQty: m.theoreticalQty,
            isApi: m.isApi,
            isFiller: m.isFiller,
            assayBasis: m.assayBasis,
          };
        }),
    });
  }
  return out;
}

