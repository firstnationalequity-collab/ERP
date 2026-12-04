import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { deliveryLines, deliveryOrders, deliveryPicks, dispatchEvidence, returnReceipts, salesOrderLines, salesOrders } from '../../db/schema/sales';

export type DeliveryRow = typeof deliveryOrders.$inferSelect;
export type DeliveryLineRow = typeof deliveryLines.$inferSelect;
export type PickRow = typeof deliveryPicks.$inferSelect;

export async function evidence(q: Queryable, companyId: string, deliveryId: string) {
  const [row] = await q.select({ id: dispatchEvidence.id, vehicle: dispatchEvidence.vehicle,
    driver: dispatchEvidence.driver, transporter: dispatchEvidence.transporter }).from(dispatchEvidence)
    .where(and(eq(dispatchEvidence.companyId, companyId), eq(dispatchEvidence.deliveryId, deliveryId)));
  return row;
}

export async function createEvidence(tx: Tx, values: typeof dispatchEvidence.$inferInsert) {
  await tx.insert(dispatchEvidence).values(values);
}

export async function proofTargetExists(q: Queryable, id: string) {
  if (!/^[1-9]\d{0,17}$/.test(id)) return false;
  const [row] = await q.select({ id: dispatchEvidence.id }).from(dispatchEvidence)
    .innerJoin(deliveryOrders, eq(deliveryOrders.id, dispatchEvidence.deliveryId))
    .where(and(eq(dispatchEvidence.id, id), eq(deliveryOrders.status, 'DISPATCHED')));
  return !!row;
}

export async function delivery(q: Queryable, companyId: string, id: string, lock = false) {
  const query = q.select().from(deliveryOrders).where(and(eq(deliveryOrders.id, id), eq(deliveryOrders.companyId, companyId)));
  return (await (lock ? query.for('update') : query))[0];
}

export async function deliveries(q: Queryable, companyId: string, search?: string, dispatchedOnly = false) {
  return q.select({ delivery: deliveryOrders, orderNo: salesOrders.docNo, customerId: salesOrders.customerId })
    .from(deliveryOrders).innerJoin(salesOrders, eq(deliveryOrders.orderId, salesOrders.id))
    .where(and(eq(deliveryOrders.companyId, companyId),
      dispatchedOnly ? eq(deliveryOrders.status, 'DISPATCHED') : undefined,
      search ? or(ilike(deliveryOrders.docNo, `%${search}%`), ilike(salesOrders.docNo, `%${search}%`)) : undefined))
    .orderBy(desc(deliveryOrders.id)).limit(200);
}

export async function openOrders(q: Queryable, companyId: string, search?: string) {
  return q.select({ id: salesOrders.id, docNo: salesOrders.docNo, customerId: salesOrders.customerId })
    .from(salesOrders).where(and(eq(salesOrders.companyId, companyId), inArray(salesOrders.status, ['CONFIRMED', 'PARTIALLY_DELIVERED']),
      search ? ilike(salesOrders.docNo, `%${search}%`) : undefined))
    .orderBy(desc(salesOrders.id)).limit(200);
}

export async function openQuantities(q: Queryable, orderId: string) {
  return q.select({
    line: salesOrderLines,
    openQty: sql<string>`(${salesOrderLines.qty} - ${salesOrderLines.dispatchedQty} - coalesce((
      select sum(dl.qty) from sales.delivery_lines dl join sales.delivery_orders d on d.id = dl.delivery_id
      where dl.order_line_id = sales.sales_order_lines.id and d.status in ('DRAFT','PICKED')
    ), 0))::text`,
  }).from(salesOrderLines).where(eq(salesOrderLines.orderId, orderId)).orderBy(salesOrderLines.lineNo);
}

export async function lines(q: Queryable, deliveryId: string) {
  return q.select({ line: deliveryLines, salesLine: salesOrderLines }).from(deliveryLines)
    .innerJoin(salesOrderLines, eq(salesOrderLines.id, deliveryLines.orderLineId))
    .where(eq(deliveryLines.deliveryId, deliveryId)).orderBy(salesOrderLines.lineNo);
}

export async function picks(q: Queryable, deliveryId: string) {
  return q.select({ pick: deliveryPicks, line: deliveryLines, returned: sql<string>`coalesce((
    select sum(qty) from sales.return_receipts where pick_id = ${deliveryPicks.id}
  ), 0)::text` }).from(deliveryPicks)
    .innerJoin(deliveryLines, eq(deliveryLines.id, deliveryPicks.lineId)).where(eq(deliveryLines.deliveryId, deliveryId))
    .orderBy(deliveryPicks.lotId, deliveryPicks.locationId, deliveryPicks.id);
}

export async function insertDelivery(tx: Tx, values: typeof deliveryOrders.$inferInsert) {
  return (await tx.insert(deliveryOrders).values(values).returning())[0]!;
}

export async function insertLines(tx: Tx, values: (typeof deliveryLines.$inferInsert)[]) {
  await tx.insert(deliveryLines).values(values);
}

export async function insertPicks(tx: Tx, values: (typeof deliveryPicks.$inferInsert)[]) {
  await tx.insert(deliveryPicks).values(values);
}

export async function recordDispatched(tx: Tx, line: DeliveryLineRow) {
  await tx.update(salesOrderLines)
    .set({ dispatchedQty: sql`${salesOrderLines.dispatchedQty} + ${line.qty}::numeric` })
    .where(eq(salesOrderLines.id, line.orderLineId));
}

export async function insertReturn(tx: Tx, values: typeof returnReceipts.$inferInsert) {
  return (await tx.insert(returnReceipts).values(values).returning())[0]!;
}

export async function returns(q: Queryable, companyId: string) {
  return q.select({ receipt: returnReceipts, deliveryNo: deliveryOrders.docNo }).from(returnReceipts)
    .innerJoin(deliveryPicks, eq(deliveryPicks.id, returnReceipts.pickId))
    .innerJoin(deliveryLines, eq(deliveryLines.id, deliveryPicks.lineId))
    .innerJoin(deliveryOrders, eq(deliveryOrders.id, deliveryLines.deliveryId))
    .where(eq(returnReceipts.companyId, companyId)).orderBy(desc(returnReceipts.id)).limit(200);
}

export async function deliveryExists(q: Queryable, id: string) {
  if (!/^\d+$/.test(id)) return false;
  return Boolean((await q.select({ id: deliveryOrders.id }).from(deliveryOrders).where(eq(deliveryOrders.id, id)))[0]);
}

export async function hasOpenDelivery(q: Queryable, orderId: string): Promise<boolean> {
  const [open] = await q.select({ id: deliveryOrders.id }).from(deliveryOrders)
    .where(and(eq(deliveryOrders.orderId, orderId), inArray(deliveryOrders.status, ['DRAFT', 'PICKED']))).limit(1);
  return Boolean(open);
}

export async function pickedByLocation(q: Queryable, companyId: string, lotIds: string[]) {
  if (!lotIds.length) return [];
  return q.select({ lotId: deliveryPicks.lotId, locationId: deliveryPicks.locationId, qty: sql<string>`sum(${deliveryPicks.qty})::text` })
    .from(deliveryPicks).innerJoin(deliveryLines, eq(deliveryLines.id, deliveryPicks.lineId))
    .innerJoin(deliveryOrders, eq(deliveryOrders.id, deliveryLines.deliveryId))
    .where(and(eq(deliveryOrders.companyId, companyId), eq(deliveryOrders.status, 'PICKED'), inArray(deliveryPicks.lotId, lotIds)))
    .groupBy(deliveryPicks.lotId, deliveryPicks.locationId);
}
