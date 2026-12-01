import { and, desc, eq } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { batchRecords, productionOutputs } from '../../db/schema/prod';

export type BatchRecordRow = typeof batchRecords.$inferSelect;

export async function batchRecordExists(q: Queryable, id: string): Promise<boolean> {
  const [row] = await q.select({ id: batchRecords.id }).from(batchRecords).where(eq(batchRecords.id, id));
  return row !== undefined;
}

export async function batchRecordsOf(q: Queryable, companyId: string, orderId: string): Promise<BatchRecordRow[]> {
  return q.select().from(batchRecords)
    .where(and(eq(batchRecords.companyId, companyId), eq(batchRecords.orderId, orderId)))
    .orderBy(desc(batchRecords.version));
}

export async function findBatchRecord(q: Queryable, companyId: string, orderId: string, docId: string): Promise<BatchRecordRow | undefined> {
  const [row] = await q.select().from(batchRecords)
    .where(and(eq(batchRecords.companyId, companyId), eq(batchRecords.orderId, orderId), eq(batchRecords.id, docId)));
  return row;
}

export async function verifiedOutput(q: Queryable, companyId: string, orderId: string) {
  const [row] = await q.select().from(productionOutputs)
    .where(and(eq(productionOutputs.companyId, companyId), eq(productionOutputs.orderId, orderId), eq(productionOutputs.status, 'VERIFIED')));
  return row;
}

export async function insertBatchRecord(tx: Tx, values: typeof batchRecords.$inferInsert): Promise<BatchRecordRow> {
  const [row] = await tx.insert(batchRecords).values(values).returning();
  if (!row) throw new Error('Batch record insert returned no row');
  return row;
}
