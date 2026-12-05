// Production orders (batches): architecture §4 "Production order / batch", §6 potency, §7.7; build-plan M6 task 1; 0052.
//   (new) → PLANNED (Planner, prod.order.manage). The batch takes the product's APPROVED master formula; its batch
//   number comes from series BATCH (AP26-0001). Each formula line becomes a material line with the theoretical
//   quantity in the item's base unit: qty per batch × unit factor × batch size ÷ formula batch size, 4 decimals.
//   While PLANNED the batch may be changed (size, date, link, notes); it then follows the product's APPROVED formula
//   of that moment.
//   Requirement (GET /:id/requirement): PLANNED = the potency-adjusted plan over today's free APPROVED stock, FEFO
//   (potency.ts); after release = the stored lot plan.
//   Lots a line may use (owner 2026-12-01, 0053): own product = Albert's lots; toll product = per formula line,
//   CUSTOMER → only that customer's lots, ALBERT → only Albert's lots (charged to the customer in M8). Never mixed.
//   Release (task 2, 0054; PLANNED → RELEASED, prod.order.manage): formula still APPROVED, every line covered by
//   APPROVED stock (a CUSTOMER line short = TOLL_MATERIAL_SHORT, else MATERIAL_NOT_AVAILABLE, with the stock held in
//   lots not approved); the lot plan is stored and reserved (inv reservations, ref PROD_ORDER) in one transaction; the
//   DB re-checks it. Cancel: PLANNED (Planner), or RELEASED while nothing is issued (Production Manager only,
//   prod.order.cancel_released, reason; reservations released; owner 2026-12-01).
//   Routing (task 4, 0056): release also needs the formula's stages (ROUTING_REQUIRED) and copies them to the batch.
//   Yield range (task 5, 0057): release also needs the formula's yield range (YIELD_RANGE_REQUIRED).
import { Decimal } from 'decimal.js';
import {
  BatchStatus,
  type CreateProductionOrderRequest,
  type MaterialRequirementDto,
  type Page,
  type ReleaseCheckDto,
  type ReleaseCheckMaterialDto,
  type ReleaseProblemDto,
  type ProductionOrderDto,
  type ProductionOrderListQuery,
  type ProductionRequirementDto,
  type UpdateProductionOrderRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { fefoCandidates, lotsByIds, releaseReservation, reservationsOfDocument, reserve, unusableStock, type FefoCandidate } from '../../engines/inventory';
import { unitFactor } from '../masters/costing-refs.service';
import {
  approvedProductionFormula,
  productionFormulaStages,
  productionFormula,
  productionItemNames,
  productionProduct,
  productionUomCodes,
  type ProductionFormulaRef,
  type ProductionProductRef,
} from '../masters/production-refs.service';
import { salesCustomers } from '../masters/sales-refs.service';
import { planRequirement, type RequirementLot, type RequirementMaterial } from './potency';
import { copyRouting } from './stages.service';
import * as repo from './production.repo';

export const PRODUCTION_ORDER_TABLE = 'prod.production_orders';
/** Number series doc type, e.g. AP26-0001 (seed). */
export const BATCH_SERIES = 'BATCH';
/** Reservations and stock movements name the batch with this document type. */
export const PROD_ORDER_DOC = 'PROD_ORDER';

export const ProductionOrderMoves = defineTransitions<BatchStatus>({
  entityTable: PRODUCTION_ORDER_TABLE,
  statuses: BatchStatus,
  moves: [
    { from: null, to: 'PLANNED', permission: 'prod.order.manage' },
    { from: 'PLANNED', to: 'RELEASED', permission: 'prod.order.manage' },
    { from: 'PLANNED', to: 'CANCELLED', permission: 'prod.order.manage', reasonRequired: true },
    // Owner 2026-12-01: a RELEASED batch with nothing issued is cancelled by the Production Manager only, with a reason.
    { from: 'RELEASED', to: 'CANCELLED', permission: 'prod.order.cancel_released', reasonRequired: true },
    // First material issue posted (task 3): the issue service moves the batch as the system.
    { from: 'RELEASED', to: 'IN_PROCESS', permission: 'SYSTEM' },
    // Batch close (task 6; 0059): the Production Manager's e-signed approval of the BATCH_CLOSE request (owner Q13).
    { from: 'IN_PROCESS', to: 'AWAITING_QA', permission: 'prod.batch.approve_close' },
  ],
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
  if (row.status === 'PLANNED') {
    const plan = await planOrder(db, auth.companyId, row, materials, companyToday());
    return { orderId: row.id, batchNo: row.batchNo, basis: 'PLAN', materials: plan.materials };
  }
  return { orderId: row.id, batchNo: row.batchNo, basis: 'RESERVED', materials: await storedPlan(db, auth.companyId, row, materials) };
}

/** What stops the release of a PLANNED batch today (nothing = it can be released). */
export async function getReleaseCheck(auth: AuthContext, id: string): Promise<ReleaseCheckDto> {
  const row = await repo.findOrder(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Production order not found');
  if (row.status !== 'PLANNED') {
    throw new AppError('INVALID_TRANSITION', `Batch ${row.batchNo} is ${row.status}; only a PLANNED batch is checked for release`, { status: row.status });
  }
  const { problems, materials } = await releaseCheck(db, auth.companyId, row, companyToday());
  return { orderId: row.id, batchNo: row.batchNo, canRelease: problems.length === 0, problems, materials };
}

// ---------------------------------------------------------------- writes

export async function createProductionOrder(auth: AuthContext, input: CreateProductionOrderRequest): Promise<ProductionOrderDto> {
  const id = await withTransaction(txContext(auth), (tx) => createProductionOrderInTx(tx, auth, input));
  return getProductionOrder(auth, id);
}

/** A PLANNED batch inside the caller's transaction (also used by planning, 0107); returns its id. */
export async function createProductionOrderInTx(tx: Tx, auth: AuthContext, input: CreateProductionOrderRequest): Promise<string> {
  const product = await activeProduct(tx, auth.companyId, input.productId);
  const formula = await approvedFormula(tx, auth.companyId, product);
  const header = headerValues(formula, product, input);
  const order = await repo.insertOrder(tx, { ...header, batchNo: await nextDocNo(tx, BATCH_SERIES), productId: product.id });
  await recordInitialStatus(tx, ProductionOrderMoves, { entityId: order.id, to: 'PLANNED', actor: auth });
  await repo.replaceMaterials(tx, order.id, await materialLines(tx, auth.companyId, formula, header.batchSize));
  return order.id;
}

/** For planning (0107): the theoretical material lines (base units) of one batch of this formula and size. */
export function formulaMaterialLines(q: Queryable, companyId: string, formula: ProductionFormulaRef, batchSize: string) {
  return materialLines(q, companyId, formula, batchSize);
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

/**
 * PLANNED → RELEASED: the lot plan of every line (APPROVED lots, FEFO, potency per lot) is stored and reserved for the
 * batch, in one transaction. Refused with the first problem of the release check (all of them in details).
 */
export async function releaseProductionOrder(auth: AuthContext, id: string): Promise<ProductionOrderDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const order = await repo.lockOrder(tx, auth.companyId, id);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    if (order.status !== 'PLANNED') {
      throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; only a PLANNED batch is released`, { status: order.status });
    }
    const check = await releaseCheck(tx, auth.companyId, order, companyToday());
    const first = PROBLEM_ORDER.map((code) => check.problems.find((p) => p.code === code)).find((p) => p !== undefined);
    if (first) throw new AppError(first.code, first.message, { problems: check.problems });
    const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
    for (const m of check.materials) {
      await repo.setAdjustedQty(tx, m.materialId, m.adjustedQty);
      await repo.insertLotPlan(
        tx,
        m.lots.map((l) => {
          const assays = m.isApi ? check.lots.get(l.lotId) : undefined;
          return {
            orderId: order.id, materialId: m.materialId, lotId: l.lotId, plannedQty: l.qty, potencyPct: l.potencyPct,
            plannedAssayPct: assays?.assayPct ?? null, plannedWaterPct: assays?.waterPct ?? null,
          };
        }),
      );
      for (const l of m.lots) await reserve(tx, auth, { ...doc, lotId: l.lotId, qty: l.qty });
    }
    await copyRouting(tx, auth, order);
    await repo.setReleased(tx, order.id, auth.userId);
    await transition(tx, ProductionOrderMoves, { entityId: order.id, to: 'RELEASED', actor: auth });
  });
  return getProductionOrder(auth, id);
}

/** PLANNED, or RELEASED with nothing issued, → CANCELLED (reason); a released batch's reservations are released. */
export async function cancelProductionOrder(auth: AuthContext, id: string, reason: string): Promise<ProductionOrderDto> {
  await withTransaction(txContext(auth, reason), async (tx) => {
    const order = await repo.lockOrder(tx, auth.companyId, id);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    const released = order.status === 'RELEASED';
    if (released && (await repo.lotPlanOf(tx, order.id)).some((l) => new Decimal(l.issuedQty).gt(0))) {
      throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} has material issued; it is not cancelled`);
    }
    // The map names each move's key: PLANNED → CANCELLED the Planner's, RELEASED → CANCELLED the Production Manager's.
    await transition(tx, ProductionOrderMoves, { entityId: order.id, to: 'CANCELLED', actor: auth, reason });
    if (released) {
      const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
      for (const r of await reservationsOfDocument(tx, auth.companyId, doc)) {
        if (new Decimal(r.qty).gt(0)) await releaseReservation(tx, auth, { ...doc, lotId: r.lotId });
      }
    }
  });
  return getProductionOrder(auth, id);
}

// ---------------------------------------------------------------- internals

/** Release problems, most basic first: the first one found is the refusal's code. */
const PROBLEM_ORDER: ReleaseProblemDto['code'][] = ['FORMULA_NOT_APPROVED', 'ROUTING_REQUIRED', 'YIELD_RANGE_REQUIRED', 'TOLL_SUPPLIER_REQUIRED', 'TOLL_MATERIAL_SHORT', 'MATERIAL_NOT_AVAILABLE'];

/** The plan of a PLANNED batch for today and every reason it cannot be released. */
async function releaseCheck(
  q: Queryable,
  companyId: string,
  order: repo.ProductionOrderRow,
  asOf: string,
) {
  const problems: ReleaseProblemDto[] = [];
  const formula = await productionFormula(q, companyId, order.formulaId);
  if (formula?.status !== 'APPROVED') {
    problems.push({ code: 'FORMULA_NOT_APPROVED', message: `The batch's master formula is ${formula?.status ?? 'missing'}, not APPROVED`, lineNo: null });
  }
  // 0056: the batch is released with its routing; a formula approved without stages needs a new version.
  if (formula && (await productionFormulaStages(q, companyId, order.formulaId)).length === 0) {
    problems.push({ code: 'ROUTING_REQUIRED', message: `Master formula v${formula.version} has no stages; approve a version with its routing`, lineNo: null });
  }
  // 0057: the output is judged against the formula's yield range.
  if (formula && formula.yieldMinPct === null) {
    problems.push({ code: 'YIELD_RANGE_REQUIRED', message: `Master formula v${formula.version} has no yield range; approve a version with one`, lineNo: null });
  }
  const rows = await repo.materialsOf(q, [order.id]);
  const { materials: plan, lots } = await planOrder(q, companyId, order, rows, asOf);
  const materials: ReleaseCheckMaterialDto[] = [];
  for (const [i, m] of plan.entries()) {
    const row = rows[i]!;
    const owner = lineOwner(order, row);
    const unusable = owner === undefined ? [] : await unusableStock(q, companyId, row.itemId, owner);
    materials.push({ ...m, unusableLots: unusable });
    if (owner === undefined) {
      problems.push({ code: 'TOLL_SUPPLIER_REQUIRED', message: `Line ${m.lineNo} (${m.itemCode}): the formula does not say who supplies it`, lineNo: m.lineNo });
      continue;
    }
    if (new Decimal(m.shortQty).gt(0)) {
      const whose = row.suppliedBy === 'CUSTOMER' ? "the customer's APPROVED stock" : 'APPROVED stock';
      const held = unusable.length === 0 ? '' : `; in lots not approved: ${unusable.map((u) => `${u.lotNo} ${u.status} ${u.qty}`).join(', ')}`;
      const assay = m.lotsWithoutAssay.length === 0 ? '' : `; approved lots without an assay: ${m.lotsWithoutAssay.join(', ')}`;
      problems.push({
        code: row.suppliedBy === 'CUSTOMER' ? 'TOLL_MATERIAL_SHORT' : 'MATERIAL_NOT_AVAILABLE',
        message: `Line ${m.lineNo} (${m.itemCode}): short ${m.shortQty} ${m.uomCode} of ${whose}${held}${assay}`,
        lineNo: m.lineNo,
      });
    }
  }
  return { problems, materials, lots };
}

/**
 * Whose lots a line uses: null = Albert's (own products, and toll lines supplied by ALBERT); a customer id = that
 * toll customer's (CUSTOMER lines); undefined = a toll line that does not say (formula approved before 0053).
 */
function lineOwner(order: repo.ProductionOrderRow, m: repo.ProductionOrderMaterialRow): string | null | undefined {
  if (order.customerId === null) return null;
  if (m.suppliedBy === 'CUSTOMER') return order.customerId;
  if (m.suppliedBy === 'ALBERT') return null;
  return undefined;
}

/** The stored lot plan of a released batch. */
async function storedPlan(
  q: Queryable,
  companyId: string,
  order: repo.ProductionOrderRow,
  materials: repo.ProductionOrderMaterialRow[],
): Promise<MaterialRequirementDto[]> {
  const plan = await repo.lotPlanOf(q, order.id);
  const lots = await lotsByIds(q, companyId, plan.map((p) => p.lotId));
  const names = await productionItemNames(q, companyId, materials.map((m) => m.itemId));
  return materials.map((m) => {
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
      suppliedBy: m.suppliedBy,
      theoreticalQty: m.theoreticalQty,
      adjustedQty: m.adjustedQty ?? '0.0000',
      lots: plan
        .filter((p) => p.materialId === m.id)
        .map((p) => ({ lotId: p.lotId, lotNo: lots.get(p.lotId)?.lotNo ?? '', qty: p.plannedQty, potencyPct: p.potencyPct, expiryDate: lots.get(p.lotId)?.expiryDate ?? null })),
      shortQty: '0.0000',
      lotsWithoutAssay: [],
    };
  });
}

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
      suppliedBy: l.suppliedBy,
    });
  }
  return out;
}

/** For an extra issue (0075): the APPROVED lots a material line may use today, FEFO (usableLots). */
export function lineLotsForExtraIssue(q: Queryable, companyId: string, order: repo.ProductionOrderRow, m: repo.ProductionOrderMaterialRow, asOf: string): Promise<FefoCandidate[]> {
  return usableLots(q, companyId, order, m, asOf);
}

/** The APPROVED lots a material line may use, FEFO (lineOwner: own lots or the toll customer's, never both). */
async function usableLots(q: Queryable, companyId: string, order: repo.ProductionOrderRow, m: repo.ProductionOrderMaterialRow, asOf: string): Promise<FefoCandidate[]> {
  const owner = lineOwner(order, m);
  if (owner === undefined) return [];
  return fefoCandidates(q, companyId, { itemId: m.itemId, purpose: 'ISSUE', asOf, ownerCustomerId: owner, forDocument: { refDocType: PROD_ORDER_DOC, refDocId: order.id } });
}

/** The potency-adjusted plan of a batch's materials over the lots it may use today (planRequirement). */
async function planOrder(
  q: Queryable,
  companyId: string,
  order: repo.ProductionOrderRow,
  materials: repo.ProductionOrderMaterialRow[],
  asOf: string,
) {
  // By material line: two lines of one item may use different owners' lots.
  const candidates = new Map<string, FefoCandidate[]>();
  for (const m of materials) candidates.set(m.id, await usableLots(q, companyId, order, m, asOf));
  const lotIds = [...candidates.values()].flat().map((c) => c.lotId);
  const lots = await lotsByIds(q, companyId, lotIds);
  const lotsByMaterial = new Map<string, RequirementLot[]>();
  for (const [materialId, list] of candidates) {
    lotsByMaterial.set(
      materialId,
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
  const plan = planRequirement(input, lotsByMaterial, (apiItemId) => factors.get(apiItemId) ?? null);
  const names = await productionItemNames(q, companyId, materials.map((m) => m.itemId));
  const expiry = new Map([...candidates.values()].flat().map((c) => [c.lotId, c.expiryDate]));
  const plannedMaterials: MaterialRequirementDto[] = plan.map((r, i) => {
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
      suppliedBy: m.suppliedBy,
      theoreticalQty: r.theoreticalQty,
      adjustedQty: r.adjustedQty,
      lots: r.lots.map((l) => ({ ...l, expiryDate: expiry.get(l.lotId) ?? null })),
      shortQty: r.shortQty,
      lotsWithoutAssay: r.lotsWithoutAssay,
    };
  });
  return { materials: plannedMaterials, lots };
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
      releasedByName: r.releasedBy ? (users.get(r.releasedBy) ?? null) : null,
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
            adjustedQty: m.adjustedQty,
            isApi: m.isApi,
            isFiller: m.isFiller,
            assayBasis: m.assayBasis,
            suppliedBy: m.suppliedBy,
          };
        }),
    });
  }
  return out;
}

