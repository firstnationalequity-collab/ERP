import { and, desc, eq } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { deviations } from '../../db/schema/qa';

export type DeviationRow = typeof deviations.$inferSelect;

export async function listDeviations(q: Queryable, companyId: string, orderId?: string) {
  return q.select().from(deviations).where(and(
    eq(deviations.companyId, companyId), orderId ? eq(deviations.orderId, orderId) : undefined,
  )).orderBy(desc(deviations.id));
}

export async function findDeviation(q: Queryable, companyId: string, id: string) {
  const [row] = await q.select().from(deviations).where(and(eq(deviations.companyId, companyId), eq(deviations.id, id)));
  return row;
}

export async function insertDeviation(tx: Tx, values: typeof deviations.$inferInsert) {
  const [row] = await tx.insert(deviations).values(values).returning();
  if (!row) throw new Error('Deviation insert returned no row');
  return row;
}

export async function hasClosedYieldDeviation(q: Queryable, companyId: string, orderId: string): Promise<boolean> {
  const [row] = await q.select({ id: deviations.id }).from(deviations).where(and(
    eq(deviations.companyId, companyId), eq(deviations.orderId, orderId), eq(deviations.status, 'CLOSED'),
    eq(deviations.category, 'YIELD_OUT_OF_RANGE'),
  )).limit(1);
  return row !== undefined;
}
