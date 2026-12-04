// Queries for the prod schema (0052–0059). No business rules here; services hold them.
import { and, asc, count, desc, eq, ilike, inArray, sql, type SQL } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import {
  batchCloseResources,
  batchCloses,
  batchStages,
  ipcResults,
  packagingReconciliations,
  lineClearances,
  materialIssues,
  productionOrderLots,
  productionOrderMaterials,
  productionOrders,
  productionOutputs,
} from '../../db/schema/prod';

export type ProductionOrderRow = typeof productionOrders.$inferSelect;
export type ProductionOrderMaterialRow = typeof productionOrderMaterials.$inferSelect;

export interface Paging {
  limit: number;
  offset: number;
}

export interface OrderHeaderValues {
  formulaId: string;
  batchSize: string;
  batchUomId: string;
  plannedDate: string;
  customerId: string | null;
  salesOrderLineId: string | null;
  notes: string | null;
}

export interface MaterialValues {
  lineNo: number;
  formulaLineId: string;
  itemId: string;
  uomId: string;
  theoreticalQty: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: ProductionOrderMaterialRow['assayBasis'];
  suppliedBy: ProductionOrderMaterialRow['suppliedBy'];
}

export async function insertOrder(tx: Tx, v: OrderHeaderValues & { batchNo: string; productId: string }): Promise<ProductionOrderRow> {
  const [row] = await tx.insert(productionOrders).values({ ...v, status: 'PLANNED' }).returning();
  if (!row) throw new Error('production order insert returned no row');
  return row;
}

export async function updateOrderHeader(tx: Tx, id: string, v: OrderHeaderValues): Promise<void> {
  await tx.update(productionOrders).set(v).where(eq(productionOrders.id, id));
}

export async function setReleased(tx: Tx, id: string, userId: string): Promise<void> {
  await tx.update(productionOrders).set({ releasedBy: userId, releasedAt: sql`now()` }).where(eq(productionOrders.id, id));
}

export async function replaceMaterials(tx: Tx, orderId: string, lines: MaterialValues[]): Promise<void> {
  await tx.delete(productionOrderMaterials).where(eq(productionOrderMaterials.orderId, orderId));
  if (lines.length > 0) await tx.insert(productionOrderMaterials).values(lines.map((l) => ({ ...l, orderId })));
}

export async function findOrder(q: Queryable, companyId: string, id: string): Promise<ProductionOrderRow | undefined> {
  const [row] = await q.select().from(productionOrders).where(and(eq(productionOrders.companyId, companyId), eq(productionOrders.id, id)));
  return row;
}

export async function ordersByIds(q: Queryable, companyId: string, ids: string[]): Promise<ProductionOrderRow[]> {
  if (!ids.length) return [];
  return q.select().from(productionOrders).where(and(eq(productionOrders.companyId, companyId), inArray(productionOrders.id, ids)));
}

export async function awaitingQa(q: Queryable, companyId: string): Promise<ProductionOrderRow[]> {
  return q.select().from(productionOrders)
    .where(and(eq(productionOrders.companyId, companyId), eq(productionOrders.status, 'AWAITING_QA')))
    .orderBy(asc(productionOrders.id));
}

export async function lockOrder(tx: Tx, companyId: string, id: string): Promise<ProductionOrderRow | undefined> {
  const [row] = await tx
    .select()
    .from(productionOrders)
    .where(and(eq(productionOrders.companyId, companyId), eq(productionOrders.id, id)))
    .for('update');
  return row;
}

export async function listOrders(
  q: Queryable,
  companyId: string,
  f: { status?: string; search?: string; productId?: string },
  paging: Paging,
): Promise<{ rows: ProductionOrderRow[]; total: number }> {
  const where: SQL[] = [eq(productionOrders.companyId, companyId)];
  if (f.status) where.push(sql`${productionOrders.status} = ${f.status}`);
  if (f.productId) where.push(eq(productionOrders.productId, f.productId));
  if (f.search) where.push(ilike(productionOrders.batchNo, `%${f.search}%`));
  const rows = await q
    .select()
    .from(productionOrders)
    .where(and(...where))
    .orderBy(desc(productionOrders.id))
    .limit(paging.limit)
    .offset(paging.offset);
  const [c] = await q.select({ n: count() }).from(productionOrders).where(and(...where));
  return { rows, total: Number(c?.n ?? 0) };
}

export async function materialsOf(q: Queryable, orderIds: string[]): Promise<ProductionOrderMaterialRow[]> {
  if (orderIds.length === 0) return [];
  return q
    .select()
    .from(productionOrderMaterials)
    .where(inArray(productionOrderMaterials.orderId, orderIds))
    .orderBy(asc(productionOrderMaterials.orderId), asc(productionOrderMaterials.lineNo));
}

// ---------------------------------------------------------------- lot plan (0054)

export type ProductionOrderLotRow = typeof productionOrderLots.$inferSelect;

export async function setAdjustedQty(tx: Tx, materialId: string, qty: string): Promise<void> {
  await tx.update(productionOrderMaterials).set({ adjustedQty: qty }).where(eq(productionOrderMaterials.id, materialId));
}

/** 0075: one extra lot-plan row (an extra issue), returned for the issue row that consumes it. */
export async function insertExtraLotPlan(tx: Tx, row: typeof productionOrderLots.$inferInsert): Promise<ProductionOrderLotRow> {
  const [created] = await tx.insert(productionOrderLots).values(row).returning();
  if (!created) throw new Error('extra lot plan insert returned no row');
  return created;
}

export async function insertLotPlan(
  tx: Tx,
  rows: (typeof productionOrderLots.$inferInsert)[],
): Promise<void> {
  if (rows.length > 0) await tx.insert(productionOrderLots).values(rows);
}

export async function lotPlanOf(q: Queryable, orderId: string): Promise<ProductionOrderLotRow[]> {
  return q.select().from(productionOrderLots).where(eq(productionOrderLots.orderId, orderId)).orderBy(asc(productionOrderLots.id));
}

// ---------------------------------------------------------------- material issues and returns (0055)

export type MaterialIssueRow = typeof materialIssues.$inferSelect;

export async function insertIssue(
  tx: Tx,
  v: Pick<MaterialIssueRow, 'orderId' | 'orderLotId' | 'kind' | 'qty' | 'locationId' | 'movementId' | 'doerEsignId' | 'reason' | 'status'>,
): Promise<MaterialIssueRow> {
  const [row] = await tx.insert(materialIssues).values(v).returning();
  if (!row) throw new Error('material issue insert returned no row');
  return row;
}

export async function lockIssue(tx: Tx, companyId: string, id: string): Promise<MaterialIssueRow | undefined> {
  const [row] = await tx.select().from(materialIssues).where(and(eq(materialIssues.companyId, companyId), eq(materialIssues.id, id))).for('update');
  return row;
}

export async function setIssueVerified(tx: Tx, id: string, userId: string, esignId: string): Promise<void> {
  await tx.update(materialIssues).set({ verifiedBy: userId, verifiedAt: sql`now()`, verifyEsignId: esignId }).where(eq(materialIssues.id, id));
}

export async function issuesOf(q: Queryable, orderId: string): Promise<MaterialIssueRow[]> {
  return q.select().from(materialIssues).where(eq(materialIssues.orderId, orderId)).orderBy(asc(materialIssues.id));
}

/** The lot plan rows of a batch, locked (issue / return in progress). */
export async function lockLotPlan(tx: Tx, orderId: string): Promise<ProductionOrderLotRow[]> {
  return tx.select().from(productionOrderLots).where(eq(productionOrderLots.orderId, orderId)).orderBy(asc(productionOrderLots.id)).for('update');
}

// ---------------------------------------------------------------- batch stages and line clearances (0056)

export type BatchStageRow = typeof batchStages.$inferSelect;
export type LineClearanceRow = typeof lineClearances.$inferSelect;

export async function insertBatchStages(tx: Tx, rows: (typeof batchStages.$inferInsert)[]): Promise<BatchStageRow[]> {
  return rows.length === 0 ? [] : tx.insert(batchStages).values(rows).returning();
}

export type PackagingReconciliationRow = typeof packagingReconciliations.$inferSelect;
/** Packaging reconciliations of a batch (0098), oldest first (the newest row per item counts). */
export async function packagingReconciliationsOf(q: Queryable, orderId: string): Promise<PackagingReconciliationRow[]> {
  return q.select().from(packagingReconciliations).where(eq(packagingReconciliations.orderId, orderId)).orderBy(asc(packagingReconciliations.id));
}
export async function insertPackagingReconciliation(tx: Tx, v: typeof packagingReconciliations.$inferInsert): Promise<void> {
  await tx.insert(packagingReconciliations).values(v);
}

export type IpcResultRow = typeof ipcResults.$inferSelect;
/** IPC results of a batch (0092). */
export async function ipcResultsOf(q: Queryable, orderId: string): Promise<IpcResultRow[]> {
  return q.select().from(ipcResults).where(eq(ipcResults.orderId, orderId)).orderBy(asc(ipcResults.id));
}
export async function insertIpcResults(tx: Tx, rows: (typeof ipcResults.$inferInsert)[]): Promise<void> {
  if (rows.length > 0) await tx.insert(ipcResults).values(rows);
}

export async function stagesOf(q: Queryable, orderId: string): Promise<BatchStageRow[]> {
  return q.select().from(batchStages).where(eq(batchStages.orderId, orderId)).orderBy(asc(batchStages.stageNo));
}

/** The stages of a batch, locked (a stage or clearance is being signed). */
export async function lockStages(tx: Tx, orderId: string): Promise<BatchStageRow[]> {
  return tx.select().from(batchStages).where(eq(batchStages.orderId, orderId)).orderBy(asc(batchStages.stageNo)).for('update');
}

export async function insertClearance(tx: Tx, v: typeof lineClearances.$inferInsert): Promise<LineClearanceRow> {
  const [row] = await tx.insert(lineClearances).values(v).returning();
  if (!row) throw new Error('line clearance insert returned no row');
  return row;
}

export async function clearancesOf(q: Queryable, orderId: string): Promise<LineClearanceRow[]> {
  return q.select().from(lineClearances).where(eq(lineClearances.orderId, orderId)).orderBy(desc(lineClearances.id));
}

export async function lockClearance(tx: Tx, companyId: string, id: string): Promise<LineClearanceRow | undefined> {
  const [row] = await tx.select().from(lineClearances).where(and(eq(lineClearances.companyId, companyId), eq(lineClearances.id, id))).for('update');
  return row;
}

/** Issues of a batch still waiting for the dispensing checker. */
export async function unverifiedIssueCount(q: Queryable, orderId: string): Promise<number> {
  const [row] = await q
    .select({ n: count() })
    .from(materialIssues)
    .where(and(eq(materialIssues.orderId, orderId), eq(materialIssues.kind, 'ISSUE'), eq(materialIssues.status, 'ISSUED')));
  return Number(row?.n ?? 0);
}

// ---------------------------------------------------------------- output / yield (0057)

export type ProductionOutputRow = typeof productionOutputs.$inferSelect;

export async function insertOutput(tx: Tx, v: typeof productionOutputs.$inferInsert): Promise<ProductionOutputRow> {
  const [row] = await tx.insert(productionOutputs).values(v).returning();
  if (!row) throw new Error('production output insert returned no row');
  return row;
}

/** Output entries of a batch, newest first. */
export async function outputsOf(q: Queryable, orderId: string): Promise<ProductionOutputRow[]> {
  return q.select().from(productionOutputs).where(eq(productionOutputs.orderId, orderId)).orderBy(desc(productionOutputs.id));
}

export async function lockOutput(tx: Tx, companyId: string, id: string): Promise<ProductionOutputRow | undefined> {
  const [row] = await tx.select().from(productionOutputs).where(and(eq(productionOutputs.companyId, companyId), eq(productionOutputs.id, id))).for('update');
  return row;
}

// ---------------------------------------------------------------- batch close (0059)

export type BatchCloseRow = typeof batchCloses.$inferSelect;
export type BatchCloseResourceRow = typeof batchCloseResources.$inferSelect;

export async function findClose(q: Queryable, orderId: string): Promise<BatchCloseRow | undefined> {
  const [row] = await q.select().from(batchCloses).where(eq(batchCloses.orderId, orderId));
  return row;
}

export async function insertClose(tx: Tx, v: typeof batchCloses.$inferInsert): Promise<BatchCloseRow> {
  const [row] = await tx.insert(batchCloses).values(v).returning();
  if (!row) throw new Error('batch close insert returned no row');
  return row;
}

export async function insertCloseResources(tx: Tx, rows: (typeof batchCloseResources.$inferInsert)[]): Promise<void> {
  if (rows.length > 0) await tx.insert(batchCloseResources).values(rows);
}

export async function closeResourcesOf(q: Queryable, closeId: string): Promise<BatchCloseResourceRow[]> {
  return q.select().from(batchCloseResources).where(eq(batchCloseResources.closeId, closeId)).orderBy(asc(batchCloseResources.id));
}

