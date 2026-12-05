// Planning / MRP (PLN-01, PLN-03, PLN-04; owner 2026-12-05; 0107). Read-only: a plan stores a snapshot and posts
// nothing; requisitions and batches made from it follow their normal flows.
//
// Demand (PLN-01): open quantity of CONFIRMED / PARTIALLY_DELIVERED sales order lines due in the horizon (due = the
//   requested delivery date, else the order date; overdue lines count today), converted to the FG base unit; plus a
//   forecast per product per month. Per month the larger of orders and forecast counts (forecast consumption): the
//   forecast above the month's orders is needed from the first of the month (today for the current month).
// FG netting: RELEASED FG stock (picked stock included: the order it was picked for is still open), FG in QUARANTINE /
//   UNDER_TEST and open batches (PLANNED, RELEASED, IN_PROCESS without a verified output). The first date cumulative
//   demand exceeds that supply is the FG needed-by date; planned batches = ⌈net ÷ one batch's output⌉ of the APPROVED
//   formula, starting `prod.mrp.lead_days` before the needed-by date (never before today).
// Materials (PLN-03): planned batches × formula lines (base units) on the batch start date, plus the lines of PLANNED
//   batches on their planned date (released batches already hold their reservations). Own materials are netted
//   separately against free APPROVED stock, QUARANTINE / UNDER_TEST stock, open POs and open requisitions; a toll
//   line the customer supplies only against that customer's stock. Shortfall = need − supply; needed-by = the first
//   date the cumulative need exceeds the supply.
// Actions (PLN-04): one DRAFT requisition per plan for the own shortfalls (Planner with purch.pr.manage; department
//   chosen), and the planned batches as PLANNED production orders; each once (DB-checked), only on the plan's day.
import { Decimal } from 'decimal.js';
import type {
  ForecastDto,
  ForecastQuery,
  GeneratePlanRequest,
  PlanDto,
  PlanMaterialDto,
  PlanProductDto,
  PlanRequisitionRequest,
  PlanSummaryDto,
  SetForecastRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { addDays, companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { planningStock } from '../../engines/inventory';
import { unitFactor } from '../masters/costing-refs.service';
import { approvedProductionFormula } from '../masters/production-refs.service';
import { planningCustomerNames, planningItems, planningProducts, type PlanningProductRef } from '../masters/planning-refs.service';
import { openOrderDemand } from '../sales/orders.service';
import { createPrInTx, planningSupply, requisitionDocNos } from '../procurement/requisitions.service';
import { createProductionOrderInTx, formulaMaterialLines } from './orders.service';
import { mrpLeadDays } from './production.settings';
import * as repo from './planning.repo';

const MANAGE = 'prod.plan.manage';
const D = (v: Decimal.Value) => new Decimal(v);
const q4 = (d: Decimal) => d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
const ZERO = new Decimal(0);

export const monthStart = (date: string) => `${date.slice(0, 7)}-01`;
/** First day of the month `n` months after `month` (YYYY-MM-01). */
export function addMonths(month: string, n: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${String(yy).padStart(4, '0')}-${String(mm + 1).padStart(2, '0')}-01`;
}
const maxDate = (a: string, b: string) => (a > b ? a : b);

function assertPlanner(auth: AuthContext): void {
  if (!auth.permissions.has(MANAGE)) throw new AppError('FORBIDDEN', 'Planning is done by the Planner (prod.plan.manage)');
}

// ---------------------------------------------------------------- forecasts

export async function listForecasts(auth: AuthContext, query: ForecastQuery): Promise<ForecastDto[]> {
  const rows = await repo.forecasts(db, auth.companyId, { from: query.from ?? monthStart(companyToday()), productId: query.productId });
  const [products, names] = await Promise.all([
    planningProducts(db, auth.companyId, { productIds: [...new Set(rows.map((r) => r.productId))] }),
    userNames(db, rows.map((r) => r.updatedBy)),
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  return rows.map((r) => ({
    id: r.id,
    productId: r.productId,
    productCode: byId.get(r.productId)?.code ?? '',
    productName: byId.get(r.productId)?.name ?? '',
    uomCode: byId.get(r.productId)?.uomCode ?? '',
    month: r.month,
    qty: r.qty,
    notes: r.notes,
    updatedBy: names.get(r.updatedBy) ?? '',
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Sets (or changes) the forecast of a product for a month: the current month or later, FG base unit. */
export async function setForecast(auth: AuthContext, input: SetForecastRequest): Promise<ForecastDto> {
  assertPlanner(auth);
  if (input.month < monthStart(companyToday())) {
    throw new AppError('VALIDATION_FAILED', 'A forecast is entered for the current or a later month', { field: 'month' });
  }
  await withTransaction(txContext(auth, 'set demand forecast'), async (tx) => {
    const [product] = await planningProducts(tx, auth.companyId, { productIds: [input.productId] });
    if (!product) throw new AppError('NOT_FOUND', 'Product not found');
    if (!product.isActive || product.itemStatus !== 'ACTIVE') {
      throw new AppError('PRODUCT_NOT_ACTIVE', `Product ${product.code} is not active`);
    }
    const qty = q4(D(input.qty));
    const notes = input.notes?.trim() || null;
    const existing = await repo.findForecast(tx, auth.companyId, input.productId, input.month, true);
    if (existing) await repo.updateForecast(tx, existing.id, { qty, notes });
    else await repo.insertForecast(tx, { productId: input.productId, month: input.month, qty, notes });
  });
  const [dto] = (await listForecasts(auth, { from: input.month, productId: input.productId })).filter((f) => f.month === input.month);
  if (!dto) throw new AppError('NOT_FOUND', 'Forecast not found');
  return dto;
}

// ---------------------------------------------------------------- plan generation

interface Need {
  date: string;
  qty: Decimal;
}

/** Total need, and the first date the cumulative need is more than the supply (null = covered). */
export function netNeeds(needs: Need[], supply: Decimal): { total: Decimal; short: Decimal; neededBy: string | null } {
  const sorted = [...needs].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let cumulative = ZERO;
  let neededBy: string | null = null;
  for (const n of sorted) {
    cumulative = cumulative.plus(n.qty);
    if (neededBy === null && cumulative.gt(supply)) neededBy = n.date;
  }
  const short = Decimal.max(cumulative.minus(supply), 0);
  return { total: cumulative, short, neededBy: short.gt(0) ? neededBy : null };
}

type MaterialKey = string; // `${itemId}:${customerId ?? ''}`
const keyOf = (itemId: string, customerId: string | null): MaterialKey => `${itemId}:${customerId ?? ''}`;

async function toBase(q: Queryable, companyId: string, itemId: string, fromUom: string, toUom: string): Promise<Decimal | null> {
  return unitFactor(q, companyId, itemId, fromUom, toUom);
}

/** Builds and stores a plan for the current month and the next `months − 1`; returns its id. */
export async function generatePlan(auth: AuthContext, input: GeneratePlanRequest): Promise<PlanDto> {
  assertPlanner(auth);
  const today = companyToday();
  const horizonFrom = monthStart(today);
  const horizonTo = addDays(addMonths(horizonFrom, input.months), -1);
  const id = await withTransaction(txContext(auth, 'generate material requirements plan'), async (tx) => {
    const companyId = auth.companyId;
    const leadDays = await mrpLeadDays(tx, companyId);

    // 1. Demand per product: orders and forecasts per month, and dated needs.
    const [soLines, fcRows] = await Promise.all([openOrderDemand(tx, companyId, horizonTo), repo.forecasts(tx, companyId, { from: horizonFrom, to: horizonTo })]);
    const products = await planningProducts(tx, companyId, {
      itemIds: [...new Set(soLines.map((l) => l.itemId))],
      productIds: [...new Set(fcRows.filter((f) => D(f.qty).gt(0)).map((f) => f.productId))],
    });
    const productById = new Map(products.map((p) => [p.id, p]));
    const productByItem = new Map<string, PlanningProductRef>();
    for (const p of products) if (!productByItem.has(p.itemId) || (p.isActive && !productByItem.get(p.itemId)!.isActive)) productByItem.set(p.itemId, p);

    const orderByMonth = new Map<string, Map<string, Need[]>>(); // product → month → needs
    const problems = new Map<string, string>();
    for (const l of soLines) {
      const p = productByItem.get(l.itemId);
      if (!p) continue; // an item sold without a product master is not made here
      const factor = await toBase(tx, companyId, l.itemId, l.uomId, p.baseUomId);
      if (factor === null) {
        problems.set(p.id, `Sales order ${l.docNo}: no unit conversion to the product's base unit`);
        continue;
      }
      const date = maxDate(l.due, today);
      const months = orderByMonth.get(p.id) ?? new Map<string, Need[]>();
      orderByMonth.set(p.id, months);
      const list = months.get(monthStart(date)) ?? [];
      months.set(monthStart(date), list);
      list.push({ date, qty: D(l.openQty).times(factor) });
    }
    const forecastByMonth = new Map<string, Map<string, Decimal>>();
    for (const f of fcRows) {
      if (!productById.has(f.productId) || D(f.qty).lte(0)) continue;
      const months = forecastByMonth.get(f.productId) ?? new Map<string, Decimal>();
      forecastByMonth.set(f.productId, months);
      months.set(f.month, D(f.qty));
    }

    const productIds = [...new Set([...orderByMonth.keys(), ...forecastByMonth.keys(), ...problems.keys()])];
    const fgStock = await planningStock(tx, companyId, productIds.map((id) => productById.get(id)!.itemId), today);
    const batches = await repo.openBatches(tx, companyId, productIds);

    const productRows: Parameters<typeof repo.insertPlanProducts>[1] = [];
    const materialNeeds = new Map<MaterialKey, { itemId: string; customerId: string | null; needs: Need[] }>();
    const addNeed = (itemId: string, customerId: string | null, need: Need) => {
      const k = keyOf(itemId, customerId);
      const entry = materialNeeds.get(k) ?? { itemId, customerId, needs: [] };
      materialNeeds.set(k, entry);
      entry.needs.push(need);
    };

    for (const productId of productIds) {
      const p = productById.get(productId)!;
      const needs: Need[] = [];
      let orderDemand = ZERO;
      let forecastDemand = ZERO;
      let demand = ZERO;
      const months = new Set([...(orderByMonth.get(productId)?.keys() ?? []), ...(forecastByMonth.get(productId)?.keys() ?? [])]);
      for (const month of months) {
        const orders = orderByMonth.get(productId)?.get(month) ?? [];
        const ordered = orders.reduce((s, n) => s.plus(n.qty), ZERO);
        const forecast = forecastByMonth.get(productId)?.get(month) ?? ZERO;
        needs.push(...orders);
        if (forecast.gt(ordered)) needs.push({ date: maxDate(month, today), qty: forecast.minus(ordered) });
        orderDemand = orderDemand.plus(ordered);
        forecastDemand = forecastDemand.plus(forecast);
        demand = demand.plus(Decimal.max(ordered, forecast));
      }
      const stock = fgStock.filter((s) => s.itemId === p.itemId);
      const released = stock.reduce((s, r) => s.plus(r.usableAll), ZERO);
      const pending = stock.reduce((s, r) => s.plus(r.pending), ZERO);
      let open = ZERO;
      let problem = problems.get(productId) ?? null;
      for (const b of batches.filter((x) => x.productId === productId)) {
        const factor = await toBase(tx, companyId, p.itemId, b.batchUomId, p.baseUomId);
        if (factor === null) problem ??= 'An open batch has no unit conversion to the product\'s base unit';
        else open = open.plus(D(b.batchSize).times(factor));
      }
      const net = netNeeds(needs, released.plus(pending).plus(open));
      let formulaId: string | null = null;
      let batchOutput: Decimal | null = null;
      let planned = 0;
      let plannedDate: string | null = null;
      if (net.short.gt(0)) {
        const formula = await approvedProductionFormula(tx, companyId, productId);
        if (!formula || formula.lines.length === 0) {
          problem ??= 'No APPROVED master formula: no batches planned';
        } else if (!p.isActive || p.itemStatus !== 'ACTIVE') {
          problem ??= 'The product is not active: no batches planned';
        } else {
          formulaId = formula.id;
          const factor = await toBase(tx, companyId, p.itemId, formula.batchUomId, p.baseUomId);
          if (factor === null) {
            problem ??= 'The formula batch unit does not convert to the product\'s base unit';
          } else {
            batchOutput = D(formula.batchSize).times(factor);
            planned = net.short.div(batchOutput).ceil().toNumber();
            if (planned > 500) {
              problem ??= `${planned} batches needed; at most 500 are planned at once`;
              planned = 500;
            }
            plannedDate = maxDate(addDays(net.neededBy!, -leadDays), today);
            try {
              for (const m of await formulaMaterialLines(tx, companyId, formula, formula.batchSize)) {
                const supplier = p.customerId !== null && m.suppliedBy === 'CUSTOMER' ? p.customerId : null;
                addNeed(m.itemId, supplier, { date: plannedDate, qty: D(m.theoreticalQty).times(planned) });
              }
            } catch (err) {
              if (!(err instanceof AppError)) throw err;
              problem ??= `Materials not exploded: ${err.message}`;
            }
          }
        }
      }
      productRows.push({
        planId: '0', productId, formulaId,
        orderDemand: q4(orderDemand), forecastDemand: q4(forecastDemand), demand: q4(demand),
        releasedStock: q4(released), pendingStock: q4(pending), openBatches: q4(open), netRequirement: q4(net.short),
        batchOutput: batchOutput ? q4(batchOutput) : null, plannedBatches: planned,
        neededBy: net.neededBy, plannedDate: planned > 0 ? plannedDate : null, problem,
      });
    }

    // 2. Material lines of PLANNED batches already made (their materials are not reserved yet).
    for (const m of await repo.plannedOrderMaterials(tx, companyId)) {
      const supplier = m.customerId !== null && m.suppliedBy === 'CUSTOMER' ? m.customerId : null;
      addNeed(m.itemId, supplier, { date: maxDate(m.plannedDate, today), qty: D(m.qty) });
    }

    // 3. Net each material against its own supply.
    const itemIds = [...new Set([...materialNeeds.values()].map((m) => m.itemId))];
    const [stock, supply] = await Promise.all([planningStock(tx, companyId, itemIds, today), planningSupply(tx, companyId, itemIds)]);
    const materialRows: Parameters<typeof repo.insertPlanMaterials>[1] = [];
    for (const m of materialNeeds.values()) {
      const s = stock.find((r) => r.itemId === m.itemId && r.ownerCustomerId === m.customerId);
      const own = m.customerId === null;
      const approved = own ? D(s?.usable ?? 0) : ZERO;
      const quarantine = own ? D(s?.pending ?? 0) : ZERO;
      const openPo = own ? D(supply.get(m.itemId)?.openPo ?? 0) : ZERO;
      const openPr = own ? D(supply.get(m.itemId)?.openPr ?? 0) : ZERO;
      const customer = own ? ZERO : D(s?.usable ?? 0).plus(s?.pending ?? 0);
      const gross = new Decimal(q4(m.needs.reduce((t, n) => t.plus(n.qty), ZERO)));
      if (gross.lte(0)) continue;
      const covered = [approved, quarantine, openPo, openPr, customer].map((v) => new Decimal(q4(v)));
      const net = netNeeds(m.needs, covered.reduce((t, v) => t.plus(v), ZERO));
      const shortfall = Decimal.max(gross.minus(covered.reduce((t, v) => t.plus(v), ZERO)), 0);
      materialRows.push({
        planId: '0', itemId: m.itemId, supplierCustomerId: m.customerId, grossQty: q4(gross),
        approvedQty: covered[0]!.toFixed(4), quarantineQty: covered[1]!.toFixed(4), openPoQty: covered[2]!.toFixed(4),
        openPrQty: covered[3]!.toFixed(4), customerStockQty: covered[4]!.toFixed(4), shortfallQty: q4(shortfall),
        neededBy: shortfall.gt(0) ? (net.neededBy ?? today) : null,
      });
    }

    const planId = await repo.insertPlan(tx, {
      docNo: await nextDocNo(tx, 'MRP_PLAN', today), planDate: today, horizonFrom, horizonTo, leadDays, notes: input.notes?.trim() || null,
    });
    await repo.insertPlanProducts(tx, productRows.map((r) => ({ ...r, planId })));
    await repo.insertPlanMaterials(tx, materialRows.map((r) => ({ ...r, planId })));
    return planId;
  });
  return getPlan(auth, id);
}

// ---------------------------------------------------------------- reads

async function summaries(q: Queryable, companyId: string, rows: Awaited<ReturnType<typeof repo.listPlans>>): Promise<PlanSummaryDto[]> {
  const [names, prs] = await Promise.all([
    userNames(q, rows.map((r) => r.createdBy)),
    requisitionDocNos(q, companyId, rows.flatMap((r) => (r.prId ? [r.prId] : []))),
  ]);
  return rows.map((r) => ({
    id: r.id, docNo: r.docNo, planDate: r.planDate, horizonFrom: r.horizonFrom, horizonTo: r.horizonTo, leadDays: r.leadDays,
    notes: r.notes, prId: r.prId, prDocNo: r.prId ? (prs.get(r.prId) ?? null) : null, createdBy: names.get(r.createdBy) ?? '',
    createdAt: r.createdAt.toISOString(), products: r.products, shortfalls: r.shortfalls,
  }));
}

export async function listPlans(auth: AuthContext): Promise<PlanSummaryDto[]> {
  return summaries(db, auth.companyId, await repo.listPlans(db, auth.companyId));
}

export async function getPlan(auth: AuthContext, id: string): Promise<PlanDto> {
  const [summary] = await summaries(db, auth.companyId, await repo.listPlans(db, auth.companyId, { id }));
  if (!summary) throw new AppError('NOT_FOUND', 'Plan not found');
  const [productRows, materialRows] = await Promise.all([repo.planProducts(db, id), repo.planMaterials(db, id)]);
  const [products, items, customers, orders] = await Promise.all([
    planningProducts(db, auth.companyId, { productIds: productRows.map((r) => r.productId) }),
    planningItems(db, auth.companyId, materialRows.map((r) => r.itemId)),
    planningCustomerNames(db, auth.companyId, materialRows.flatMap((r) => (r.supplierCustomerId ? [r.supplierCustomerId] : []))),
    repo.planOrders(db, productRows.map((r) => r.id)),
  ]);
  const formulaVersions = new Map<string, number>();
  for (const r of productRows) {
    if (!r.formulaId) continue;
    const f = await approvedProductionFormula(db, auth.companyId, r.productId);
    if (f && f.id === r.formulaId) formulaVersions.set(r.id, f.version);
  }
  const byProduct = new Map(products.map((p) => [p.id, p]));
  const productLines: PlanProductDto[] = productRows.map((r) => {
    const p = byProduct.get(r.productId);
    return {
      id: r.id, productId: r.productId, productCode: p?.code ?? '', productName: p?.name ?? '', customerName: p?.customerName ?? null,
      uomCode: p?.uomCode ?? '', formulaVersion: formulaVersions.get(r.id) ?? null,
      orderDemand: r.orderDemand, forecastDemand: r.forecastDemand, demand: r.demand, releasedStock: r.releasedStock,
      pendingStock: r.pendingStock, openBatches: r.openBatches, netRequirement: r.netRequirement, batchOutput: r.batchOutput,
      plannedBatches: r.plannedBatches, neededBy: r.neededBy, plannedDate: r.plannedDate, problem: r.problem,
      orders: orders.filter((o) => o.planProductId === r.id).map(({ id: oid, batchNo, status }) => ({ id: oid, batchNo, status })),
    };
  });
  const materials: PlanMaterialDto[] = materialRows.map((r) => {
    const i = items.get(r.itemId);
    return {
      id: r.id, itemId: r.itemId, itemCode: i?.code ?? '', itemName: i?.name ?? '', itemType: i?.type ?? '', uomCode: i?.uomCode ?? '',
      supplierCustomerId: r.supplierCustomerId, supplierCustomerName: r.supplierCustomerId ? (customers.get(r.supplierCustomerId) ?? null) : null,
      grossQty: r.grossQty, approvedQty: r.approvedQty, quarantineQty: r.quarantineQty, openPoQty: r.openPoQty, openPrQty: r.openPrQty,
      customerStockQty: r.customerStockQty, shortfallQty: r.shortfallQty, neededBy: r.neededBy,
    };
  });
  return { ...summary, productLines, materials };
}

// ---------------------------------------------------------------- actions (PLN-04)

async function lockTodaysPlan(tx: Tx, companyId: string, id: string): Promise<repo.PlanRow> {
  const plan = await repo.findPlan(tx, companyId, id, true);
  if (!plan) throw new AppError('NOT_FOUND', 'Plan not found');
  if (plan.planDate !== companyToday()) {
    throw new AppError('INVALID_TRANSITION', `Plan ${plan.docNo} is from ${plan.planDate}; generate a new plan to act on today's figures`);
  }
  return plan;
}

/** One DRAFT requisition for the plan's own-material shortfalls (the requester's department chosen). */
export async function createPlanRequisition(auth: AuthContext, id: string, input: PlanRequisitionRequest): Promise<PlanDto> {
  assertPlanner(auth);
  if (!auth.permissions.has('purch.pr.manage')) throw new AppError('FORBIDDEN', 'Raising a requisition needs purch.pr.manage');
  await withTransaction(txContext(auth, 'requisition from plan'), async (tx) => {
    const plan = await lockTodaysPlan(tx, auth.companyId, id);
    if (plan.prId) throw new AppError('PLAN_ALREADY_ACTIONED', `Plan ${plan.docNo} already has its requisition`);
    const lines = (await repo.planMaterials(tx, id)).filter((m) => m.supplierCustomerId === null && D(m.shortfallQty).gt(0));
    if (lines.length === 0) throw new AppError('VALIDATION_FAILED', `Plan ${plan.docNo} has no shortfall of Albert's materials to requisition`);
    const today = companyToday();
    const earliest = lines.map((l) => l.neededBy ?? today).sort()[0]!;
    const prId = await createPrInTx(tx, auth, {
      prDate: today,
      requiredBy: maxDate(earliest, today),
      department: input.department,
      notes: `From material requirements plan ${plan.docNo}`,
      lines: lines.map((l) => ({ itemId: l.itemId, qty: l.shortfallQty, notes: l.neededBy ? `Needed by ${l.neededBy.split('-').reverse().join('-')}` : null })),
    });
    await repo.setPlanPr(tx, id, prId);
  });
  return getPlan(auth, id);
}

/** The plan's batches as PLANNED production orders (each plan line once; the DB refuses more than planned). */
export async function createPlanOrders(auth: AuthContext, id: string): Promise<PlanDto> {
  assertPlanner(auth);
  await withTransaction(txContext(auth, 'production orders from plan'), async (tx) => {
    const plan = await lockTodaysPlan(tx, auth.companyId, id);
    const lines = (await repo.planProducts(tx, id)).filter((l) => l.plannedBatches > 0);
    const linked = await repo.planOrders(tx, lines.map((l) => l.id));
    const today = companyToday();
    let created = 0;
    for (const line of lines) {
      const have = linked.filter((o) => o.planProductId === line.id).length;
      for (let n = have; n < line.plannedBatches; n += 1) {
        const orderId = await createProductionOrderInTx(tx, auth, {
          productId: line.productId,
          plannedDate: maxDate(line.plannedDate ?? today, today),
          notes: `From material requirements plan ${plan.docNo}`,
        });
        await repo.linkPlanOrder(tx, line.id, orderId);
        created += 1;
      }
    }
    if (created === 0) {
      throw new AppError(lines.length === 0 ? 'VALIDATION_FAILED' : 'PLAN_ALREADY_ACTIONED',
        lines.length === 0 ? `Plan ${plan.docNo} plans no batches` : `Plan ${plan.docNo} already has its production orders`);
    }
  });
  return getPlan(auth, id);
}
