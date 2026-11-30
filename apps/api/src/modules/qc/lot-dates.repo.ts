// Queries behind lot-dates.service.ts. No business rules here.
import { and, asc, eq } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { lotDateCorrections } from '../../db/schema/qc';

export type LotDateCorrectionRow = typeof lotDateCorrections.$inferSelect;
export type NewLotDateCorrection = Pick<
  typeof lotDateCorrections.$inferInsert,
  | 'lotId'
  | 'lotStatus'
  | 'sampleRequestId'
  | 'oldMfgDate'
  | 'newMfgDate'
  | 'oldExpiryDate'
  | 'newExpiryDate'
  | 'oldRetestDate'
  | 'newRetestDate'
  | 'reason'
  | 'coaAttachmentId'
  | 'esignId'
>;

export async function insertCorrection(tx: Tx, values: NewLotDateCorrection): Promise<LotDateCorrectionRow> {
  const [row] = await tx.insert(lotDateCorrections).values(values).returning();
  if (!row) throw new Error('lot date correction insert returned nothing');
  return row;
}

export async function correctionsOfLot(q: Queryable, companyId: string, lotId: string): Promise<LotDateCorrectionRow[]> {
  return q
    .select()
    .from(lotDateCorrections)
    .where(and(eq(lotDateCorrections.companyId, companyId), eq(lotDateCorrections.lotId, lotId)))
    .orderBy(asc(lotDateCorrections.id));
}
