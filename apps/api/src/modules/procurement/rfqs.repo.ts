import { and, count, desc, eq, ilike, sql } from 'drizzle-orm';
import type { CreateRfqRequest, RecordRfqOffer, RfqStatus } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { prLines, purchaseRequisitions, rfqLines, rfqOffers, rfqs } from '../../db/schema/purch';

const head = {
  id: rfqs.id, docNo: rfqs.docNo, prId: rfqs.prId, prDocNo: purchaseRequisitions.docNo, requestDate: rfqs.requestDate,
  status: rfqs.status, waiverReason: rfqs.waiverReason, poId: rfqs.poId, selectedOfferId: rfqs.selectedOfferId,
};
const header = (q: Queryable) => q.select(head).from(rfqs).innerJoin(purchaseRequisitions, eq(purchaseRequisitions.id, rfqs.prId));
export async function list(q: Queryable, companyId: string, page: number, pageSize: number, status?: RfqStatus, search?: string) {
  const where = and(eq(rfqs.companyId, companyId), status && eq(rfqs.status, status), search ? ilike(rfqs.docNo, `%${search}%`) : undefined);
  const [items, totals] = await Promise.all([
    header(q).where(where).orderBy(desc(rfqs.id)).limit(pageSize).offset((page - 1) * pageSize),
    q.select({ total: count() }).from(rfqs).where(where),
  ]);
  return { items, total: totals[0]!.total, page, pageSize };
}
export async function find(q: Queryable, companyId: string, id: string) {
  return (await header(q).where(and(eq(rfqs.companyId, companyId), eq(rfqs.id, id))))[0];
}
export async function lock(tx: Tx, companyId: string, id: string) {
  return (await tx.select().from(rfqs).where(and(eq(rfqs.companyId, companyId), eq(rfqs.id, id))).for('update'))[0];
}
export async function lines(q: Queryable, id: string) {
  return q.select({ prLineId: rfqLines.prLineId, qty: rfqLines.qty, itemId: prLines.itemId }).from(rfqLines)
    .innerJoin(prLines, eq(prLines.id, rfqLines.prLineId)).where(eq(rfqLines.rfqId, id)).orderBy(rfqLines.id);
}
export async function offers(q: Queryable, id: string) {
  return q.select().from(rfqOffers).where(eq(rfqOffers.rfqId, id)).orderBy(rfqOffers.id);
}
export async function insert(tx: Tx, input: CreateRfqRequest, docNo: string, requestDate: string) {
  const id = (await tx.insert(rfqs).values({ docNo, requestDate, prId: input.prId, status: 'OPEN' }).returning({ id: rfqs.id }))[0]!.id;
  await tx.insert(rfqLines).values(input.lines.map((line) => ({ ...line, rfqId: id })));
  await tx.insert(rfqOffers).values(input.vendorIds.map((vendorId) => ({ rfqId: id, vendorId })));
  return id;
}
export async function recordOffer(tx: Tx, id: string, input: RecordRfqOffer) {
  await tx.update(rfqOffers).set(input).where(eq(rfqOffers.id, id));
}
export async function assertPoRfq(q: Queryable, companyId: string, poId: string, total: string, rate: string) {
  await q.execute(sql`SELECT purch.assert_po_rfq(${companyId}::bigint,${poId}::bigint,round(${total}::numeric*${rate}::numeric,2))`);
}
