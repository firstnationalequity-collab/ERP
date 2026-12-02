import { and, eq, inArray } from 'drizzle-orm';
import { Decimal } from 'decimal.js';
import type { Queryable } from '../../db/client';
import { batchCloses, materialIssues, productionOrderLots, productionOrderMaterials, productionOrders, productionOutputs } from '../../db/schema/prod';
import { movementsOfDocument } from '../../engines/inventory';
import { productionItemNames } from '../masters/production-refs.service';

export async function billableBatches(q: Queryable, companyId: string, batchNos: string[]) {
  if (!batchNos.length) return [];
  const orders = await q.select({ id: productionOrders.id, batchNo: productionOrders.batchNo, outputQty: productionOutputs.qty })
    .from(productionOrders).innerJoin(batchCloses, eq(batchCloses.orderId, productionOrders.id))
    .innerJoin(productionOutputs, and(eq(productionOutputs.orderId, productionOrders.id), eq(productionOutputs.status, 'VERIFIED')))
    .where(and(eq(productionOrders.companyId, companyId), inArray(productionOrders.batchNo, batchNos)));
  return Promise.all(orders.map(async (order) => {
    const materials = await q.select({ itemId: productionOrderMaterials.itemId, movementId: materialIssues.movementId })
      .from(materialIssues).innerJoin(productionOrderLots, eq(productionOrderLots.id, materialIssues.orderLotId))
      .innerJoin(productionOrderMaterials, eq(productionOrderMaterials.id, productionOrderLots.materialId))
      .where(and(eq(materialIssues.orderId, order.id), eq(productionOrderMaterials.suppliedBy, 'ALBERT')));
    const names = await productionItemNames(q, companyId, materials.map((m) => m.itemId));
    const movements = new Map((await movementsOfDocument(q, companyId, { refDocId: order.id, refDocType: 'PROD_ORDER' })).map((m) => [m.id, m.value]));
    const costs = new Map<string, Decimal>();
    for (const { itemId, movementId } of materials) {
      const value = movements.get(movementId);
      if (value === undefined) throw new Error('Closed production material movement is missing');
      costs.set(itemId, (costs.get(itemId) ?? new Decimal(0)).minus(value));
    }
    return { ...order, materials: [...costs].map(([itemId, cost]) => ({ itemId, name: names.get(itemId)?.name ?? itemId, cost })) };
  }));
}
