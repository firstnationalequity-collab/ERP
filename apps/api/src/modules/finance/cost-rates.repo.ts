// Queries for fin.cost_rates (0059). No business rules here.
import { and, asc, desc, eq, inArray, lte, type SQL } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { costRates } from '../../db/schema/fin';

export type CostRateRow = typeof costRates.$inferSelect;

export async function listCostRates(q: Queryable, companyId: string, lineId?: string): Promise<CostRateRow[]> {
  const where: SQL[] = [eq(costRates.companyId, companyId)];
  if (lineId) where.push(eq(costRates.productionLineId, lineId));
  return q
    .select()
    .from(costRates)
    .where(and(...where))
    .orderBy(asc(costRates.productionLineId), desc(costRates.effectiveFrom))
    .limit(1000);
}

export async function findCostRate(q: Queryable, companyId: string, id: string, lock = false): Promise<CostRateRow | undefined> {
  const query = q.select().from(costRates).where(and(eq(costRates.companyId, companyId), eq(costRates.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function findByLineAndDate(q: Queryable, companyId: string, lineId: string, effectiveFrom: string): Promise<CostRateRow | undefined> {
  const [row] = await q
    .select()
    .from(costRates)
    .where(and(eq(costRates.companyId, companyId), eq(costRates.productionLineId, lineId), eq(costRates.effectiveFrom, effectiveFrom)));
  return row;
}

/** Every rate of the lines starting on or before `onOrBefore`, newest first per line. */
export async function ratesUpTo(q: Queryable, companyId: string, lineIds: string[], onOrBefore: string): Promise<CostRateRow[]> {
  if (lineIds.length === 0) return [];
  return q
    .select()
    .from(costRates)
    .where(and(eq(costRates.companyId, companyId), inArray(costRates.productionLineId, lineIds), lte(costRates.effectiveFrom, onOrBefore)))
    .orderBy(asc(costRates.productionLineId), desc(costRates.effectiveFrom));
}

export async function insertCostRate(tx: Tx, v: typeof costRates.$inferInsert): Promise<string> {
  const [row] = await tx.insert(costRates).values(v).returning({ id: costRates.id });
  if (!row) throw new Error('cost rate insert returned no row');
  return row.id;
}

export async function updateCostRate(tx: Tx, id: string, v: Partial<typeof costRates.$inferInsert>): Promise<void> {
  await tx.update(costRates).set(v).where(eq(costRates.id, id));
}
