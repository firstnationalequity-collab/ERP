import { and, desc, eq, gte, lte, or, sql } from 'drizzle-orm';
import type { FbrListQuery } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { arDocuments, arPdfVersions, fbrSubmissions } from '../../db/schema/ar';

export type FbrRow = typeof fbrSubmissions.$inferSelect;
type Channel = Pick<FbrRow, 'mode' | 'connector'>;

export async function findSubmission(q: Queryable, companyId: string, id: string, lock = false) {
  const query = q.select().from(fbrSubmissions).where(and(eq(fbrSubmissions.companyId, companyId), eq(fbrSubmissions.id, id)));
  return (await (lock ? query.for('update') : query))[0];
}

export async function forDocument(q: Queryable, companyId: string, docId: string) {
  return (await q.select().from(fbrSubmissions)
    .where(and(eq(fbrSubmissions.companyId, companyId), eq(fbrSubmissions.documentId, docId))))[0];
}

export async function insertSubmission(tx: Tx, docId: string, channel: Channel) {
  return (await tx.insert(fbrSubmissions).values({ documentId: docId, ...channel, status: 'PENDING' })
    .onConflictDoNothing({ target: fbrSubmissions.documentId }).returning())[0];
}

export async function countAttempt(tx: Tx, id: string) {
  return (await tx.update(fbrSubmissions).set({ attempts: sql`${fbrSubmissions.attempts} + 1` })
    .where(eq(fbrSubmissions.id, id)).returning())[0]!;
}

export async function beginDispatch(tx: Tx, id: string, dispatchedAt: Date, request: unknown) {
  await tx.update(fbrSubmissions).set({ dispatchedAt, request, response: null }).where(eq(fbrSubmissions.id, id));
}

export async function due(q: Queryable, channel: Channel) {
  return q.select({ id: fbrSubmissions.id, companyId: fbrSubmissions.companyId }).from(fbrSubmissions)
    .where(and(eq(fbrSubmissions.mode, channel.mode), eq(fbrSubmissions.connector, channel.connector), or(
      sql`(${fbrSubmissions.dispatchedAt} IS NULL AND ${fbrSubmissions.nextAttemptAt} <= now())`,
      sql`${fbrSubmissions.dispatchedAt} < now() - interval '5 minutes'`,
      sql`(${fbrSubmissions.status} = 'SUBMITTED' AND NOT EXISTS (
        SELECT FROM fin.ar_pdf_versions p WHERE p.document_id = ${fbrSubmissions.documentId}
          AND p.status = 'CURRENT' AND p.fbr_invoice_no = ${fbrSubmissions.fbrInvoiceNo}
      ))`,
    )))
    .orderBy(fbrSubmissions.nextAttemptAt, fbrSubmissions.id).limit(100);
}

export async function list(q: Queryable, companyId: string, input: FbrListQuery) {
  const where = and(eq(fbrSubmissions.companyId, companyId),
    input.status ? eq(fbrSubmissions.status, input.status) : undefined,
    input.from ? gte(arDocuments.docDate, input.from) : undefined,
    input.to ? lte(arDocuments.docDate, input.to) : undefined,
  );
  const joined = q.select({ row: fbrSubmissions, docDate: arDocuments.docDate, docNo: arDocuments.docNo, kind: arDocuments.kind })
    .from(fbrSubmissions).innerJoin(arDocuments, eq(arDocuments.id, fbrSubmissions.documentId)).where(where);
  const rows = await joined.orderBy(desc(arDocuments.docDate), desc(fbrSubmissions.id)).limit(input.pageSize).offset((input.page - 1) * input.pageSize);
  const [count] = await q.select({ total: sql<number>`count(*)::int` }).from(fbrSubmissions)
    .innerJoin(arDocuments, eq(arDocuments.id, fbrSubmissions.documentId)).where(where);
  return { rows, total: count?.total ?? 0 };
}

export const pdfVersions = (q: Queryable, companyId: string, docId: string) => q.select().from(arPdfVersions)
  .where(and(eq(arPdfVersions.companyId, companyId), eq(arPdfVersions.documentId, docId))).orderBy(desc(arPdfVersions.version));

export async function insertPdf(tx: Tx, values: typeof arPdfVersions.$inferInsert) {
  return (await tx.insert(arPdfVersions).values(values).returning())[0]!;
}
