import { and, count, desc, eq, ilike, or } from 'drizzle-orm';
import type { CreateEnquiry, EnquiryQuery } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { customers, items } from '../../db/schema/masters';
import { enquiries } from '../../db/schema/sales';

const selection = {
  id: enquiries.id, docNo: enquiries.docNo, status: enquiries.status, quotationId: enquiries.quotationId,
  customerId: enquiries.customerId, itemId: enquiries.itemId, uomId: enquiries.uomId,
  strength: enquiries.strength, pack: enquiries.pack, qty: enquiries.qty,
  customerName: customers.name, productName: items.name,
};

function select(q: Queryable) {
  return q.select(selection).from(enquiries).innerJoin(customers, eq(customers.id, enquiries.customerId))
    .innerJoin(items, eq(items.id, enquiries.itemId));
}

export async function list(q: Queryable, companyId: string, { page, pageSize, search, status }: EnquiryQuery) {
  const filter = and(eq(enquiries.companyId, companyId), status ? eq(enquiries.status, status) : undefined,
    search ? or(ilike(enquiries.docNo, `%${search}%`), ilike(customers.name, `%${search}%`), ilike(items.name, `%${search}%`)) : undefined);
  const [records, totals] = await Promise.all([
    select(q).where(filter).orderBy(desc(enquiries.id)).limit(pageSize).offset((page - 1) * pageSize),
    q.select({ total: count() }).from(enquiries).innerJoin(customers, eq(customers.id, enquiries.customerId))
      .innerJoin(items, eq(items.id, enquiries.itemId)).where(filter),
  ]);
  return { items: records, total: totals[0]!.total, page, pageSize };
}

export async function find(q: Queryable, companyId: string, id: string) {
  return (await select(q).where(and(eq(enquiries.companyId, companyId), eq(enquiries.id, id))))[0];
}
export async function lock(tx: Tx, companyId: string, id: string) {
  return (await tx.select().from(enquiries).where(and(eq(enquiries.companyId, companyId), eq(enquiries.id, id))).for('update'))[0];
}
export async function insert(tx: Tx, input: CreateEnquiry, docNo: string) {
  return (await tx.insert(enquiries).values({ ...input, docNo, status: 'OPEN' }).returning({ id: enquiries.id }))[0]!.id;
}
