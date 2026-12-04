// Queries of letters of credit and their postings (0090). Journals are read and written only through engines/posting.
import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { lcPostings, lettersOfCredit, vendorPayments } from '../../db/schema/purch';

export type LcRow = typeof lettersOfCredit.$inferSelect;
export type LcPostingRow = typeof lcPostings.$inferSelect;

export async function insertLc(tx: Tx, values: typeof lettersOfCredit.$inferInsert): Promise<LcRow> {
  const [row] = await tx.insert(lettersOfCredit).values(values).returning();
  if (!row) throw new Error('letter of credit insert returned no row');
  return row;
}

export async function updateLc(tx: Tx, id: string, values: Partial<typeof lettersOfCredit.$inferInsert>): Promise<void> {
  await tx.update(lettersOfCredit).set(values).where(eq(lettersOfCredit.id, id));
}

export async function findLc(q: Queryable, companyId: string, id: string, lock = false): Promise<LcRow | undefined> {
  const query = q.select().from(lettersOfCredit).where(and(eq(lettersOfCredit.companyId, companyId), eq(lettersOfCredit.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function lcsByIds(q: Queryable, companyId: string, ids: string[]): Promise<LcRow[]> {
  if (ids.length === 0) return [];
  return q.select().from(lettersOfCredit).where(and(eq(lettersOfCredit.companyId, companyId), inArray(lettersOfCredit.id, [...new Set(ids)])));
}

export async function listLcs(q: Queryable, companyId: string, f: { status?: string; vendorId?: string; search?: string }, limit: number, offset: number) {
  const where = and(
    eq(lettersOfCredit.companyId, companyId),
    f.status ? eq(lettersOfCredit.status, f.status as LcRow['status']) : undefined,
    f.vendorId ? eq(lettersOfCredit.vendorId, f.vendorId) : undefined,
    f.search
      ? or(ilike(lettersOfCredit.docNo, `%${f.search}%`), ilike(lettersOfCredit.lcNo, `%${f.search}%`), ilike(lettersOfCredit.bankName, `%${f.search}%`))
      : undefined,
  );
  const rows = await q.select().from(lettersOfCredit).where(where).orderBy(desc(lettersOfCredit.id)).limit(limit).offset(offset);
  const [total] = await q.select({ n: sql<number>`count(*)::int` }).from(lettersOfCredit).where(where);
  return { rows, total: total?.n ?? 0 };
}

export async function insertPosting(tx: Tx, values: typeof lcPostings.$inferInsert): Promise<LcPostingRow> {
  const [row] = await tx.insert(lcPostings).values(values).returning();
  if (!row) throw new Error('LC posting insert returned no row');
  return row;
}

export async function findPosting(q: Queryable, companyId: string, id: string, lock = false): Promise<LcPostingRow | undefined> {
  const query = q.select().from(lcPostings).where(and(eq(lcPostings.companyId, companyId), eq(lcPostings.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function postingsOf(q: Queryable, lcIds: string[]): Promise<LcPostingRow[]> {
  if (lcIds.length === 0) return [];
  return q.select().from(lcPostings).where(inArray(lcPostings.lcId, lcIds)).orderBy(asc(lcPostings.postingDate), asc(lcPostings.id));
}

/** Σ net paid of POSTED vendor payments through each LC. */
export async function settledByLc(q: Queryable, lcIds: string[]): Promise<Map<string, string>> {
  if (lcIds.length === 0) return new Map();
  const rows = await q
    .select({ lcId: vendorPayments.lcId, total: sql<string>`sum(${vendorPayments.netPaid})::numeric(18,2)::text` })
    .from(vendorPayments)
    .where(and(inArray(vendorPayments.lcId, lcIds), eq(vendorPayments.status, 'POSTED')))
    .groupBy(vendorPayments.lcId);
  return new Map(rows.map((r) => [r.lcId!, r.total]));
}
