// Queries for planning / MRP (0107). No business rules here: see planning.service.ts.
import { and, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { demandForecasts, mrpPlanMaterials, mrpPlanOrders, mrpPlanProducts, mrpPlans, productionOrders } from '../../db/schema/prod';

export type ForecastRow = typeof demandForecasts.$inferSelect;
export type PlanRow = typeof mrpPlans.$inferSelect;
export type PlanProductRow = typeof mrpPlanProducts.$inferSelect;
export type PlanMaterialRow = typeof mrpPlanMaterials.$inferSelect;

export async function forecasts(q: Queryable, companyId: string, f: { from?: string; to?: string; productId?: string }): Promise<ForecastRow[]> {
  return q.select().from(demandForecasts).where(and(
    eq(demandForecasts.companyId, companyId),
    f.from ? gte(demandForecasts.month, f.from) : undefined,
    f.to ? lte(demandForecasts.month, f.to) : undefined,
    f.productId ? eq(demandForecasts.productId, f.productId) : undefined,
  )).orderBy(demandForecasts.month, demandForecasts.productId).limit(5000);
}

export async function findForecast(q: Queryable, companyId: string, productId: string, month: string, lock = false) {
  const query = q.select().from(demandForecasts).where(and(eq(demandForecasts.companyId, companyId),
    eq(demandForecasts.productId, productId), eq(demandForecasts.month, month)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function insertForecast(tx: Tx, v: typeof demandForecasts.$inferInsert): Promise<string> {
  const [row] = await tx.insert(demandForecasts).values(v).returning({ id: demandForecasts.id });
  if (!row) throw new Error('forecast insert returned no row');
  return row.id;
}

export async function updateForecast(tx: Tx, id: string, v: { qty: string; notes: string | null }): Promise<void> {
  await tx.update(demandForecasts).set(v).where(eq(demandForecasts.id, id));
}

/** Batches not yet turned into FG stock: PLANNED, RELEASED, IN_PROCESS without a VERIFIED output. */
export async function openBatches(q: Queryable, companyId: string, productIds: string[]) {
  if (productIds.length === 0) return [];
  return q.select({ id: productionOrders.id, productId: productionOrders.productId, batchSize: productionOrders.batchSize, batchUomId: productionOrders.batchUomId })
    .from(productionOrders)
    .where(and(eq(productionOrders.companyId, companyId), inArray(productionOrders.productId, productIds),
      inArray(productionOrders.status, ['PLANNED', 'RELEASED', 'IN_PROCESS']),
      sql`NOT EXISTS (SELECT 1 FROM prod.production_outputs o WHERE o.order_id = ${productionOrders.id} AND o.status = 'VERIFIED')`));
}

/** Material lines of PLANNED batches (nothing reserved yet): their need on the planned date. */
export async function plannedOrderMaterials(q: Queryable, companyId: string) {
  const { rows } = await q.execute<{ orderId: string; plannedDate: string; customerId: string | null; itemId: string; qty: string; suppliedBy: string | null }>(sql`
    SELECT o.id::text AS "orderId", o.planned_date::text AS "plannedDate", o.customer_id::text AS "customerId",
           m.item_id::text AS "itemId", coalesce(m.adjusted_qty, m.theoretical_qty)::text AS qty, m.supplied_by AS "suppliedBy"
      FROM prod.production_orders o JOIN prod.production_order_materials m ON m.order_id = o.id
     WHERE o.company_id = ${companyId} AND o.status = 'PLANNED'`);
  return rows;
}

export async function insertPlan(tx: Tx, v: typeof mrpPlans.$inferInsert): Promise<string> {
  const [row] = await tx.insert(mrpPlans).values(v).returning({ id: mrpPlans.id });
  if (!row) throw new Error('plan insert returned no row');
  return row.id;
}

export async function insertPlanProducts(tx: Tx, rows: (typeof mrpPlanProducts.$inferInsert)[]): Promise<void> {
  if (rows.length) await tx.insert(mrpPlanProducts).values(rows);
}

export async function insertPlanMaterials(tx: Tx, rows: (typeof mrpPlanMaterials.$inferInsert)[]): Promise<void> {
  if (rows.length) await tx.insert(mrpPlanMaterials).values(rows);
}

export async function listPlans(q: Queryable, companyId: string, f: { id?: string; limit?: number } = {}) {
  const { rows } = await q.execute<PlanRow & { products: number; shortfalls: number }>(sql`
    SELECT p.id::text AS "id", p.company_id::text AS "companyId", p.doc_no AS "docNo", p.plan_date::text AS "planDate",
           p.horizon_from::text AS "horizonFrom", p.horizon_to::text AS "horizonTo", p.lead_days AS "leadDays", p.notes AS "notes",
           p.pr_id::text AS "prId", p.created_at AS "createdAt", p.created_by::text AS "createdBy", p.updated_at AS "updatedAt",
           p.updated_by::text AS "updatedBy",
           (SELECT count(*)::int FROM prod.mrp_plan_products x WHERE x.plan_id = p.id) AS products,
           (SELECT count(*)::int FROM prod.mrp_plan_materials x WHERE x.plan_id = p.id AND x.shortfall_qty > 0) AS shortfalls
      FROM prod.mrp_plans p WHERE p.company_id = ${companyId} ${f.id ? sql`AND p.id = ${f.id}` : sql``}
     ORDER BY p.id DESC LIMIT ${f.limit ?? 100}`);
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt) }));
}

export async function findPlan(q: Queryable, companyId: string, id: string, lock = false): Promise<PlanRow | undefined> {
  const query = q.select().from(mrpPlans).where(and(eq(mrpPlans.companyId, companyId), eq(mrpPlans.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function latestPlanId(q: Queryable, companyId: string): Promise<string | undefined> {
  const [row] = await q.select({ id: mrpPlans.id }).from(mrpPlans).where(eq(mrpPlans.companyId, companyId)).orderBy(desc(mrpPlans.id)).limit(1);
  return row?.id;
}

export async function planProducts(q: Queryable, planId: string): Promise<PlanProductRow[]> {
  return q.select().from(mrpPlanProducts).where(eq(mrpPlanProducts.planId, planId)).orderBy(mrpPlanProducts.id);
}

export async function planMaterials(q: Queryable, planId: string): Promise<PlanMaterialRow[]> {
  return q.select().from(mrpPlanMaterials).where(eq(mrpPlanMaterials.planId, planId)).orderBy(mrpPlanMaterials.id);
}

export async function setPlanPr(tx: Tx, planId: string, prId: string): Promise<void> {
  await tx.update(mrpPlans).set({ prId }).where(eq(mrpPlans.id, planId));
}

export async function planOrders(q: Queryable, planProductIds: string[]) {
  if (planProductIds.length === 0) return [];
  return q.select({ planProductId: mrpPlanOrders.planProductId, id: productionOrders.id, batchNo: productionOrders.batchNo, status: productionOrders.status })
    .from(mrpPlanOrders).innerJoin(productionOrders, eq(productionOrders.id, mrpPlanOrders.productionOrderId))
    .where(inArray(mrpPlanOrders.planProductId, planProductIds)).orderBy(productionOrders.id);
}

export async function linkPlanOrder(tx: Tx, planProductId: string, productionOrderId: string): Promise<void> {
  await tx.insert(mrpPlanOrders).values({ planProductId, productionOrderId });
}
