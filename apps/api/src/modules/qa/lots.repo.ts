// Queries behind lots.service.ts (QA lot decisions). No business rules here.
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { lotRejections } from '../../db/schema/qa';

export type LotRejectionRow = typeof lotRejections.$inferSelect;
export type NewLotRejection = Pick<typeof lotRejections.$inferInsert, 'lotId' | 'fromStatus' | 'reasonCategory' | 'description' | 'reason' | 'esignId'>;

export async function insertLotRejection(tx: Tx, values: NewLotRejection): Promise<LotRejectionRow> {
  const [row] = await tx.insert(lotRejections).values(values).returning();
  if (!row) throw new Error('lot rejection insert returned nothing');
  return row;
}

export async function rejectionsOfLots(q: Queryable, companyId: string, lotIds: string[]): Promise<LotRejectionRow[]> {
  if (lotIds.length === 0) return [];
  return q
    .select()
    .from(lotRejections)
    .where(and(eq(lotRejections.companyId, companyId), inArray(lotRejections.lotId, lotIds)))
    .orderBy(asc(lotRejections.id));
}
