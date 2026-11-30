// Queries for the sales schema (0047). No business rules here; services hold them.
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import { quotationLines, quotations } from '../../db/schema/sales';

export type QuotationRow = typeof quotations.$inferSelect;
export type QuotationLineRow = typeof quotationLines.$inferSelect;

export interface Paging {
  limit: number;
  offset: number;
}

export interface QuotationHeaderValues {
  customerId: string;
  quotationDate: string;
  validUntil: string;
  currency: string;
  notes: string | null;
  totalAmount: string;
  maxDiscountPercent: string;
}

export type QuotationLineValues = Omit<
  QuotationLineRow,
  'id' | 'companyId' | 'quotationId' | 'createdAt' | 'createdBy' | 'updatedAt' | 'updatedBy' | 'belowCost'
>;

export async function insertQuotation(
  q: Queryable,
  v: QuotationHeaderValues & { docNo: string; version: number; supersedesId: string | null; revisionReason: string | null },
): Promise<string> {
  const [row] = await q.insert(quotations).values({ ...v, status: 'DRAFT' }).returning({ id: quotations.id });
  if (!row) throw new Error('quotation insert returned no row');
  return row.id;
}

export async function updateQuotationHeader(q: Queryable, id: string, v: QuotationHeaderValues): Promise<void> {
  await q.update(quotations).set(v).where(eq(quotations.id, id));
}

export async function findQuotation(q: Queryable, companyId: string, id: string, lock = false): Promise<QuotationRow | undefined> {
  const query = q.select().from(quotations).where(and(eq(quotations.companyId, companyId), eq(quotations.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listQuotations(
  q: Queryable,
  companyId: string,
  f: { status?: string; search?: string; customerId?: string; latestOnly?: boolean },
  paging: Paging,
): Promise<{ rows: QuotationRow[]; total: number }> {
  const where: SQL[] = [eq(quotations.companyId, companyId)];
  if (f.status) where.push(sql`${quotations.status} = ${f.status}`);
  if (f.customerId) where.push(eq(quotations.customerId, f.customerId));
  if (f.search) {
    const s = `%${f.search}%`;
    const cond = or(ilike(quotations.docNo, s), ilike(quotations.notes, s));
    if (cond) where.push(cond);
  }
  if (f.latestOnly) {
    const newer = alias(quotations, 'newer');
    where.push(notExists(q.select({ one: sql`1` }).from(newer).where(eq(newer.supersedesId, quotations.id))));
  }
  const rows = await q
    .select()
    .from(quotations)
    .where(and(...where))
    .orderBy(desc(quotations.id))
    .limit(paging.limit)
    .offset(paging.offset);
  const [c] = await q.select({ n: count() }).from(quotations).where(and(...where));
  return { rows, total: Number(c?.n ?? 0) };
}

/** Old version id → the id of the version that replaced it. */
export async function revisionsOf(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await q
    .select({ id: quotations.id, supersedesId: quotations.supersedesId })
    .from(quotations)
    .where(and(isNotNull(quotations.supersedesId), inArray(quotations.supersedesId, ids)));
  return new Map(rows.flatMap((r) => (r.supersedesId ? [[r.supersedesId, r.id] as const] : [])));
}

export async function quotationLinesOf(q: Queryable, quotationIds: string[]): Promise<QuotationLineRow[]> {
  if (quotationIds.length === 0) return [];
  return q
    .select()
    .from(quotationLines)
    .where(inArray(quotationLines.quotationId, quotationIds))
    .orderBy(asc(quotationLines.quotationId), asc(quotationLines.lineNo));
}

export async function replaceQuotationLines(q: Queryable, quotationId: string, lines: QuotationLineValues[]): Promise<void> {
  await q.delete(quotationLines).where(eq(quotationLines.quotationId, quotationId));
  if (lines.length > 0) await q.insert(quotationLines).values(lines.map((l) => ({ ...l, quotationId })));
}
