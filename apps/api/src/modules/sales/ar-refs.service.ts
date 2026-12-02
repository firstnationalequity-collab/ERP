import { and, eq, inArray } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { deliveryLines, deliveryOrders, deliveryPicks, returnReceipts, salesOrderLines, salesOrders } from '../../db/schema/sales';
import { lockCustomerCredit } from './sales.repo';

export { lockCustomerCredit };

export async function invoiceDeliveryLines(q: Queryable, companyId: string, customerId: string, ids?: string[], lock = false) {
  if (ids?.length === 0) return [];
  if (lock && ids) {
    await q.select({ id: deliveryLines.id }).from(deliveryLines)
      .where(and(eq(deliveryLines.companyId, companyId), inArray(deliveryLines.id, ids)))
      .orderBy(deliveryLines.id).for('update');
  }
  return q.select({
    id: deliveryLines.id, deliveryId: deliveryOrders.id, deliveryNo: deliveryOrders.docNo,
    qty: deliveryLines.qty, baseQty: deliveryLines.baseQty, ownerCustomerId: deliveryLines.ownerCustomerId,
    itemId: salesOrderLines.itemId, unitPrice: salesOrderLines.unitPrice, uomId: salesOrderLines.uomId,
    orderNo: salesOrders.docNo, currency: salesOrders.currency, exchangeRate: salesOrders.exchangeRate,
  }).from(deliveryLines)
    .innerJoin(deliveryOrders, eq(deliveryOrders.id, deliveryLines.deliveryId))
    .innerJoin(salesOrders, eq(salesOrders.id, deliveryOrders.orderId))
    .innerJoin(salesOrderLines, eq(salesOrderLines.id, deliveryLines.orderLineId))
    .where(and(eq(deliveryOrders.companyId, companyId), eq(salesOrders.customerId, customerId),
      eq(deliveryOrders.status, 'DISPATCHED'), ids ? inArray(deliveryLines.id, ids) : undefined))
    .orderBy(deliveryLines.id);
}

export async function invoicePicks(q: Queryable, companyId: string, lineIds: string[]) {
  if (!lineIds.length) return [];
  return q.select({ lineId: deliveryPicks.lineId, lotId: deliveryPicks.lotId, qty: deliveryPicks.qty })
    .from(deliveryPicks).where(and(eq(deliveryPicks.companyId, companyId), inArray(deliveryPicks.lineId, lineIds)))
    .orderBy(deliveryPicks.id);
}

export async function invoiceReturns(q: Queryable, companyId: string, deliveryLineIds: string[]) {
  if (!deliveryLineIds.length) return [];
  return q.select({ id: returnReceipts.id, deliveryLineId: deliveryPicks.lineId, docNo: returnReceipts.docNo, qty: returnReceipts.qty })
    .from(returnReceipts).innerJoin(deliveryPicks, eq(deliveryPicks.id, returnReceipts.pickId))
    .where(and(eq(returnReceipts.companyId, companyId), inArray(deliveryPicks.lineId, deliveryLineIds)))
    .orderBy(returnReceipts.id);
}
