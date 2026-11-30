// Queries for the sales schema (0047). No business rules here; services hold them.
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, notExists, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import { creditChecks, quotationLines, quotations, salesOrderLines, salesOrders } from '../../db/schema/sales';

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

// ---------------------------------------------------------------- sales orders (0049)

export type SalesOrderRow = typeof salesOrders.$inferSelect;
export type SalesOrderLineRow = typeof salesOrderLines.$inferSelect;
export type CreditCheckRow = typeof creditChecks.$inferSelect;

export interface SalesOrderHeaderValues {
  customerId: string;
  quotationId: string | null;
  orderDate: string;
  currency: string;
  customerPoRef: string | null;
  requestedDeliveryDate: string | null;
  notes: string | null;
  totalAmount: string;
}
export type SalesOrderLineValues = Pick<
  SalesOrderLineRow,
  'lineNo' | 'itemId' | 'uomId' | 'qty' | 'unitPrice' | 'priceSource' | 'quotationLineId' | 'priceListId' | 'lineAmount' | 'notes'
>;

export async function insertSalesOrder(q: Queryable, v: SalesOrderHeaderValues & { docNo: string }): Promise<string> {
  const [row] = await q.insert(salesOrders).values({ ...v, status: 'DRAFT' }).returning({ id: salesOrders.id });
  if (!row) throw new Error('sales order insert returned no row');
  return row.id;
}

export async function updateSalesOrderHeader(q: Queryable, id: string, v: SalesOrderHeaderValues): Promise<void> {
  await q.update(salesOrders).set(v).where(eq(salesOrders.id, id));
}

export async function findSalesOrder(q: Queryable, companyId: string, id: string, lock = false): Promise<SalesOrderRow | undefined> {
  const query = q.select().from(salesOrders).where(and(eq(salesOrders.companyId, companyId), eq(salesOrders.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listSalesOrders(
  q: Queryable,
  companyId: string,
  f: { status?: string; search?: string; customerId?: string },
  paging: Paging,
): Promise<{ rows: SalesOrderRow[]; total: number }> {
  const where: SQL[] = [eq(salesOrders.companyId, companyId)];
  if (f.status) where.push(sql`${salesOrders.status} = ${f.status}`);
  if (f.customerId) where.push(eq(salesOrders.customerId, f.customerId));
  if (f.search) {
    const s = `%${f.search}%`;
    const cond = or(ilike(salesOrders.docNo, s), ilike(salesOrders.customerPoRef, s), ilike(salesOrders.notes, s));
    if (cond) where.push(cond);
  }
  const rows = await q
    .select()
    .from(salesOrders)
    .where(and(...where))
    .orderBy(desc(salesOrders.id))
    .limit(paging.limit)
    .offset(paging.offset);
  const [c] = await q.select({ n: count() }).from(salesOrders).where(and(...where));
  return { rows, total: Number(c?.n ?? 0) };
}

export async function salesOrderLinesOf(q: Queryable, orderIds: string[]): Promise<SalesOrderLineRow[]> {
  if (orderIds.length === 0) return [];
  return q
    .select()
    .from(salesOrderLines)
    .where(inArray(salesOrderLines.orderId, orderIds))
    .orderBy(asc(salesOrderLines.orderId), asc(salesOrderLines.lineNo));
}

export async function replaceSalesOrderLines(q: Queryable, orderId: string, lines: SalesOrderLineValues[]): Promise<void> {
  await q.delete(salesOrderLines).where(eq(salesOrderLines.orderId, orderId));
  if (lines.length > 0) await q.insert(salesOrderLines).values(lines.map((l) => ({ ...l, orderId })));
}

/** One credit check at a time per customer (transaction-scoped advisory lock). */
export async function lockCustomerCredit(q: Queryable, customerId: string): Promise<void> {
  await q.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`sales.credit:${customerId}`}))`);
}

/** Confirmed orders of a customer not yet invoiced, in PKR (same sum as sales.unbilled_orders), leaving one out. */
export async function unbilledOrders(q: Queryable, companyId: string, customerId: string, exceptOrderId: string): Promise<string> {
  const rows = await q.execute<{ v: string }>(sql`
    SELECT coalesce(sum(round((o.total_amount - o.invoiced_amount) * o.exchange_rate, 2)), 0)::numeric(18,2)::text AS v
      FROM sales.sales_orders o
     WHERE o.company_id = ${companyId} AND o.customer_id = ${customerId} AND o.id <> ${exceptOrderId}
       AND o.status IN ('CONFIRMED', 'PARTIALLY_DISPATCHED', 'DISPATCHED')`);
  return rows.rows[0]?.v ?? '0.00';
}

/** The customer's other orders on ON_CREDIT_HOLD, oldest first, with their amount in PKR at their confirm rate. */
export async function heldOrders(q: Queryable, companyId: string, customerId: string, exceptOrderId: string) {
  const rows = await q.execute<{ id: string; doc_no: string; order_date: string; currency: string; total_amount: string; amount_pkr: string }>(sql`
    SELECT o.id::text AS id, o.doc_no, to_char(o.order_date, 'YYYY-MM-DD') AS order_date, o.currency, o.total_amount::text AS total_amount,
           round(o.total_amount * o.exchange_rate, 2)::numeric(18,2)::text AS amount_pkr
      FROM sales.sales_orders o
     WHERE o.company_id = ${companyId} AND o.customer_id = ${customerId} AND o.id <> ${exceptOrderId} AND o.status = 'ON_CREDIT_HOLD'
     ORDER BY o.id`);
  return rows.rows;
}

export async function insertCreditCheck(q: Queryable, v: Omit<typeof creditChecks.$inferInsert, 'id' | 'companyId'>): Promise<CreditCheckRow> {
  const [row] = await q.insert(creditChecks).values(v).returning();
  if (!row) throw new Error('credit check insert returned no row');
  return row;
}

/** The latest credit check of each order. */
export async function latestCreditChecks(q: Queryable, orderIds: string[]): Promise<Map<string, CreditCheckRow>> {
  if (orderIds.length === 0) return new Map();
  const rows = await q.select().from(creditChecks).where(inArray(creditChecks.orderId, orderIds)).orderBy(asc(creditChecks.id));
  return new Map(rows.map((r) => [r.orderId, r]));
}

export async function quotationDocNos(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await q.select({ id: quotations.id, docNo: quotations.docNo, version: quotations.version }).from(quotations).where(inArray(quotations.id, ids));
  return new Map(rows.map((r) => [r.id, r.version > 1 ? `${r.docNo} v${r.version}` : r.docNo]));
}
