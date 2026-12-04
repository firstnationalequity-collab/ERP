// Queries of the inventory module's documents (stock adjustments, cycle counts; 0078). Stock itself is read and
// written only through engines/inventory.
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { cycleCountLines, cycleCounts, stockAdjustmentLines, stockAdjustments } from '../../db/schema/inv-documents';

export type AdjustmentRow = typeof stockAdjustments.$inferSelect;
export type AdjustmentLineRow = typeof stockAdjustmentLines.$inferSelect;
export type CountRow = typeof cycleCounts.$inferSelect;
export type CountLineRow = typeof cycleCountLines.$inferSelect;

// ---------------------------------------------------------------- adjustments

export async function insertAdjustment(tx: Tx, values: typeof stockAdjustments.$inferInsert): Promise<AdjustmentRow> {
  const [row] = await tx.insert(stockAdjustments).values(values).returning();
  if (!row) throw new Error('stock adjustment insert returned no row');
  return row;
}

export async function findAdjustment(q: Queryable, companyId: string, id: string, lock = false): Promise<AdjustmentRow | undefined> {
  const query = q.select().from(stockAdjustments).where(and(eq(stockAdjustments.companyId, companyId), eq(stockAdjustments.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listAdjustments(q: Queryable, companyId: string, status: string | undefined, limit: number, offset: number) {
  const where = and(eq(stockAdjustments.companyId, companyId), status ? eq(stockAdjustments.status, status as AdjustmentRow['status']) : undefined);
  const rows = await q.select().from(stockAdjustments).where(where).orderBy(desc(stockAdjustments.id)).limit(limit).offset(offset);
  const [total] = await q.select({ n: sql<number>`count(*)::int` }).from(stockAdjustments).where(where);
  return { rows, total: total?.n ?? 0 };
}

export async function updateAdjustment(tx: Tx, id: string, values: Partial<typeof stockAdjustments.$inferInsert>): Promise<void> {
  await tx.update(stockAdjustments).set(values).where(eq(stockAdjustments.id, id));
}

export async function adjustmentLinesOf(q: Queryable, adjustmentIds: string[]): Promise<AdjustmentLineRow[]> {
  if (adjustmentIds.length === 0) return [];
  return q
    .select()
    .from(stockAdjustmentLines)
    .where(inArray(stockAdjustmentLines.adjustmentId, adjustmentIds))
    .orderBy(asc(stockAdjustmentLines.adjustmentId), asc(stockAdjustmentLines.lineNo));
}

/** Draft lines are replaced whole on every save. */
export async function replaceAdjustmentLines(
  tx: Tx,
  adjustmentId: string,
  lines: { lotId: string; locationId: string; direction: 'IN' | 'OUT'; qty: string }[],
): Promise<void> {
  await tx.delete(stockAdjustmentLines).where(eq(stockAdjustmentLines.adjustmentId, adjustmentId));
  if (lines.length) await tx.insert(stockAdjustmentLines).values(lines.map((l, i) => ({ ...l, adjustmentId, lineNo: i + 1 })));
}

export async function setLineMovement(tx: Tx, lineId: string, movementId: string): Promise<void> {
  await tx.update(stockAdjustmentLines).set({ movementId }).where(eq(stockAdjustmentLines.id, lineId));
}

/** The count's adjustment that is not cancelled (one at most), else the latest one. */
export async function adjustmentsOfCounts(q: Queryable, countIds: string[]): Promise<AdjustmentRow[]> {
  if (countIds.length === 0) return [];
  return q
    .select()
    .from(stockAdjustments)
    .where(and(inArray(stockAdjustments.cycleCountId, countIds), ne(stockAdjustments.status, 'CANCELLED')));
}

// ---------------------------------------------------------------- cycle counts

export async function insertCount(tx: Tx, values: typeof cycleCounts.$inferInsert): Promise<CountRow> {
  const [row] = await tx.insert(cycleCounts).values(values).returning();
  if (!row) throw new Error('cycle count insert returned no row');
  return row;
}

export async function findCount(q: Queryable, companyId: string, id: string, lock = false): Promise<CountRow | undefined> {
  const query = q.select().from(cycleCounts).where(and(eq(cycleCounts.companyId, companyId), eq(cycleCounts.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function countsByIds(q: Queryable, companyId: string, ids: string[]): Promise<CountRow[]> {
  if (ids.length === 0) return [];
  return q.select().from(cycleCounts).where(and(eq(cycleCounts.companyId, companyId), inArray(cycleCounts.id, ids)));
}

export async function listCounts(q: Queryable, companyId: string, status: string | undefined, limit: number, offset: number) {
  const where = and(eq(cycleCounts.companyId, companyId), status ? eq(cycleCounts.status, status as CountRow['status']) : undefined);
  const rows = await q.select().from(cycleCounts).where(where).orderBy(desc(cycleCounts.id)).limit(limit).offset(offset);
  const [total] = await q.select({ n: sql<number>`count(*)::int` }).from(cycleCounts).where(where);
  return { rows, total: total?.n ?? 0 };
}

export async function insertCountLines(tx: Tx, rows: (typeof cycleCountLines.$inferInsert)[]): Promise<void> {
  if (rows.length) await tx.insert(cycleCountLines).values(rows);
}

export async function countLinesOf(q: Queryable, countIds: string[], lock = false): Promise<CountLineRow[]> {
  if (countIds.length === 0) return [];
  const query = q.select().from(cycleCountLines).where(inArray(cycleCountLines.countId, countIds)).orderBy(asc(cycleCountLines.countId), asc(cycleCountLines.lineNo));
  return lock ? query.for('update') : query;
}

export async function setCountedQty(tx: Tx, lineId: string, countedQty: string): Promise<void> {
  await tx.update(cycleCountLines).set({ countedQty }).where(eq(cycleCountLines.id, lineId));
}

export async function setSystemQty(tx: Tx, lineId: string, systemQty: string): Promise<void> {
  await tx.update(cycleCountLines).set({ systemQty }).where(eq(cycleCountLines.id, lineId));
}
