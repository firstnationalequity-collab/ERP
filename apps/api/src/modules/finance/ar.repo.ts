import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { ArKind } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { arAllocations, arCreditLines, arDocuments, arInvoiceLines } from '../../db/schema/ar';
import { accounts, journalEntries, journalLines, postingRules } from '../../db/schema/fin';

export type ArRow = typeof arDocuments.$inferSelect;
export type InvoiceLine = typeof arInvoiceLines.$inferSelect;

export async function document(q: Queryable, companyId: string, id: string, lock = false) {
  const query = q.select().from(arDocuments).where(and(eq(arDocuments.companyId, companyId), eq(arDocuments.id, id)));
  return (await (lock ? query.for('update') : query))[0];
}
export async function documents(q: Queryable, companyId: string, kinds: ArKind[], query: { search?: string; postedOnly?: boolean; customerIds: string[] }) {
  const search = query.search ? `%${query.search}%` : undefined;
  return q.select().from(arDocuments).where(and(
    eq(arDocuments.companyId, companyId), inArray(arDocuments.kind, kinds),
    query.postedOnly ? eq(arDocuments.status, 'POSTED') : undefined,
    search ? or(ilike(arDocuments.docNo, search),
      query.customerIds.length ? inArray(arDocuments.customerId, query.customerIds) : undefined) : undefined,
  )).orderBy(desc(arDocuments.id)).limit(250);
}
export async function exists(q: Queryable, id: string) {
  if (!/^\d+$/.test(id)) return false;
  return Boolean((await q.select({ id: arDocuments.id }).from(arDocuments).where(eq(arDocuments.id, id)))[0]);
}
export const invoiceLines = (q: Queryable, id: string) => q.select().from(arInvoiceLines).where(eq(arInvoiceLines.documentId, id)).orderBy(arInvoiceLines.id);
export const creditLines = (q: Queryable, id: string) => q.select().from(arCreditLines).where(eq(arCreditLines.documentId, id)).orderBy(arCreditLines.id);
export const allocations = (q: Queryable, id: string) => q.select().from(arAllocations).where(eq(arAllocations.receiptId, id)).orderBy(arAllocations.id);
export async function insertDocument(tx: Tx, row: typeof arDocuments.$inferInsert) {
  return (await tx.insert(arDocuments).values(row).returning())[0]!;
}
export async function openingReferenceTaken(q: Queryable, companyId: string, customerId: string, reference: string) {
  const [found] = await q.select({ id: arDocuments.id }).from(arDocuments).where(and(
    eq(arDocuments.companyId, companyId), eq(arDocuments.customerId, customerId), eq(arDocuments.origin, 'OPENING'),
    sql`${arDocuments.status}<>'REVERSED'`,
    sql`upper(btrim(${arDocuments.legacyInvoiceNo}))=upper(btrim(${reference}))`,
  )).limit(1);
  return Boolean(found);
}
export const insertInvoiceLines = (tx: Tx, lines: (typeof arInvoiceLines.$inferInsert)[]) => tx.insert(arInvoiceLines).values(lines);
export const insertCreditLines = (tx: Tx, lines: (typeof arCreditLines.$inferInsert)[]) => tx.insert(arCreditLines).values(lines);
export const insertAllocations = (tx: Tx, lines: (typeof arAllocations.$inferInsert)[]) => tx.insert(arAllocations).values(lines);

export async function billedDeliveries(q: Queryable, ids: string[]) {
  if (!ids.length) return [];
  return q.select({ id: arInvoiceLines.deliveryLineId }).from(arInvoiceLines)
    .innerJoin(arDocuments, eq(arDocuments.id, arInvoiceLines.documentId))
    .where(and(inArray(arInvoiceLines.deliveryLineId, ids), inArray(arDocuments.status, ['DRAFT', 'POSTED'])));
}

export async function creditedLines(q: Queryable, invoiceId: string) {
  return q.select({ line: arCreditLines, status: arDocuments.status }).from(arCreditLines)
    .innerJoin(arDocuments, eq(arDocuments.id, arCreditLines.documentId))
    .where(and(eq(arDocuments.invoiceId, invoiceId), inArray(arDocuments.status, ['DRAFT', 'PENDING_APPROVAL', 'POSTED'])));
}

export async function openAmount(q: Queryable, invoiceId: string, asOf: string): Promise<string> {
  return (await q.execute<{ amount: string }>(sql`SELECT fin.invoice_open(${invoiceId}, ${asOf}::date)::text AS amount`)).rows[0]?.amount ?? '0';
}

export async function bankAccounts(q: Queryable, companyId: string) {
  return q.select({ id: accounts.id, code: accounts.code, name: accounts.name }).from(postingRules)
    .innerJoin(accounts, eq(accounts.id, postingRules.accountId))
    .where(and(eq(postingRules.companyId, companyId), eq(postingRules.event, 'CUSTOMER_RECEIPT'),
      eq(postingRules.accountRole, 'BANK'), eq(postingRules.isActive, true), eq(accounts.isActive, true),
      eq(accounts.isPostable, true), sql`${postingRules.itemCategoryId} IS NULL`));
}

export async function receivables(q: Queryable, companyId: string, asOf: string, customerId?: string) {
  const rows = await q.execute<{ id: string; doc_no: string; customer_id: string; doc_date: string; due_date: string; total: string; open: string; days_past: number }>(sql`
    SELECT d.id::text, d.doc_no, d.customer_id::text, d.doc_date::text, d.due_date::text, d.total::text,
           fin.invoice_open(d.id,${asOf}::date)::text AS open, (${asOf}::date-d.due_date) AS days_past
    FROM fin.ar_documents d JOIN fin.journal_entries j ON j.id=d.journal_id
    LEFT JOIN fin.journal_entries r ON r.id=d.reverse_journal_id
    WHERE d.company_id=${companyId} AND d.kind IN ('SALES_INVOICE','TOLL_INVOICE')
      AND j.entry_date<=${asOf}::date AND (r.id IS NULL OR r.entry_date>${asOf}::date)
      ${customerId ? sql`AND d.customer_id=${customerId}` : sql``}
    ORDER BY d.due_date,d.id`);
  return rows.rows;
}

export async function ledger(q: Queryable, companyId: string, asOf: string, customerId: string) {
  return q.select({
    id: journalLines.id, date: journalEntries.entryDate, journalNo: journalEntries.docNo, sourceType: journalEntries.sourceType,
    sourceId: journalEntries.sourceId, narration: journalEntries.narration, debit: journalLines.debit, credit: journalLines.credit,
  }).from(journalLines).innerJoin(journalEntries, eq(journalEntries.id, journalLines.entryId))
    .where(and(eq(journalLines.companyId, companyId), eq(journalLines.customerId, customerId),
      inArray(journalEntries.status, ['POSTED', 'REVERSED']),
      sql`${journalEntries.entryDate} <= ${asOf}::date`,
      sql`EXISTS (SELECT 1 FROM fin.posting_rules p WHERE p.company_id=${companyId}
        AND p.account_role='ACCOUNTS_RECEIVABLE' AND p.account_id=${journalLines.accountId})`))
    .orderBy(journalEntries.entryDate, journalEntries.id, journalLines.lineNo);
}

export async function invoiceInUse(q: Queryable, id: string): Promise<boolean> {
  const { rows } = await q.execute<{ used: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM fin.ar_allocations a JOIN fin.ar_documents d ON d.id=a.receipt_id
      WHERE a.invoice_id=${id} AND d.status IN ('DRAFT','POSTED'))
      OR EXISTS (SELECT 1 FROM fin.ar_documents d WHERE d.invoice_id=${id} AND d.status IN ('DRAFT','PENDING_APPROVAL','POSTED')) AS used`);
  return Boolean(rows[0]?.used);
}

export async function receiptAdvances(q: Queryable, companyId: string, asOf: string, customerId?: string) {
  const rows = await q.execute<{ customer_id: string; advance: string }>(sql`
    SELECT d.customer_id::text, sum(d.total-coalesce((SELECT sum(a.amount) FROM fin.ar_allocations a WHERE a.receipt_id=d.id),0))::text AS advance
    FROM fin.ar_documents d JOIN fin.journal_entries j ON j.id=d.journal_id
    LEFT JOIN fin.journal_entries r ON r.id=d.reverse_journal_id
    WHERE d.company_id=${companyId} AND d.kind='CUSTOMER_RECEIPT' AND j.entry_date<=${asOf}::date
      AND (r.id IS NULL OR r.entry_date>${asOf}::date) ${customerId ? sql`AND d.customer_id=${customerId}` : sql``}
    GROUP BY d.customer_id
    HAVING sum(d.total-coalesce((SELECT sum(a.amount) FROM fin.ar_allocations a WHERE a.receipt_id=d.id),0))>0
    ORDER BY d.customer_id`);
  return rows.rows;
}
