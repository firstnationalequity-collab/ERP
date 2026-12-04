import { and, count, desc, eq, sql } from 'drizzle-orm';
import { importRecords, purchaseOrders } from '../../db/schema/purch';
import type { Queryable, Tx } from '../../db/client';

export async function insert(tx: Tx, values: typeof importRecords.$inferInsert) {
  const [record] = await tx.insert(importRecords).values(values).returning({ id: importRecords.id });
  return record!.id;
}

export async function get(q: Queryable, companyId: string, id: string) {
  const [value] = await q.select().from(importRecords).where(and(eq(importRecords.companyId, companyId), eq(importRecords.id, id)));
  return value;
}

export async function list(q: Queryable, companyId: string, page: number, search?: string) {
  const filter = and(eq(importRecords.companyId, companyId), search ? sql`
    strpos(lower(concat_ws(' ',${importRecords.docNo},${importRecords.proformaNo},${purchaseOrders.docNo},
      ${importRecords.billOfLading},${importRecords.gdNo})), lower(${search})) > 0` : undefined);
  const items = await q.select({ record: importRecords, poDocNo: purchaseOrders.docNo, currency: purchaseOrders.currency })
    .from(importRecords).innerJoin(purchaseOrders, eq(purchaseOrders.id, importRecords.poId))
    .where(filter).orderBy(desc(importRecords.id)).limit(25).offset((page-1)*25);
  const [total] = await q.select({ count: count() }).from(importRecords)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, importRecords.poId)).where(filter);
  return { items, total: total?.count ?? 0 };
}
