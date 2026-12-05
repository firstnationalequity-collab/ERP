// Master data planning needs (0107, PLN-01/03/04): products with their FG item's base unit and customer, and item
// names / types / units. Exported so production never reads master tables itself (CLAUDE.md module rule). Read-only.
import { and, eq, inArray, or, type SQL } from 'drizzle-orm';
import type { ItemStatus } from '@albert/shared';
import type { Queryable } from '../../db/client';
import { customers, items, products, uoms } from '../../db/schema/masters';

export interface PlanningProductRef {
  id: string;
  itemId: string;
  code: string;
  name: string;
  baseUomId: string;
  uomCode: string;
  customerId: string | null;
  customerName: string | null;
  isActive: boolean;
  itemStatus: ItemStatus;
}

async function productRows(q: Queryable, companyId: string, where: SQL): Promise<PlanningProductRef[]> {
  return q
    .select({
      id: products.id,
      itemId: products.itemId,
      code: items.code,
      name: items.name,
      baseUomId: items.baseUomId,
      uomCode: uoms.code,
      customerId: products.customerId,
      customerName: customers.name,
      isActive: products.isActive,
      itemStatus: items.status,
    })
    .from(products)
    .innerJoin(items, eq(items.id, products.itemId))
    .innerJoin(uoms, eq(uoms.id, items.baseUomId))
    .leftJoin(customers, eq(customers.id, products.customerId))
    .where(and(eq(products.companyId, companyId), where));
}

/** Products by id or by FG item id (a sales order line names the item). */
export async function planningProducts(q: Queryable, companyId: string, f: { productIds?: string[]; itemIds?: string[] }): Promise<PlanningProductRef[]> {
  const byId = f.productIds?.length ? inArray(products.id, f.productIds) : undefined;
  const byItem = f.itemIds?.length ? inArray(products.itemId, f.itemIds) : undefined;
  const where = byId && byItem ? or(byId, byItem) : (byId ?? byItem);
  if (!where) return [];
  return productRows(q, companyId, where);
}

export interface PlanningItemRef {
  code: string;
  name: string;
  type: string;
  uomCode: string;
}

export async function planningItems(q: Queryable, companyId: string, itemIds: string[]): Promise<Map<string, PlanningItemRef>> {
  if (itemIds.length === 0) return new Map();
  const rows = await q
    .select({ id: items.id, code: items.code, name: items.name, type: items.type, uomCode: uoms.code })
    .from(items)
    .innerJoin(uoms, eq(uoms.id, items.baseUomId))
    .where(and(eq(items.companyId, companyId), inArray(items.id, [...new Set(itemIds)])));
  return new Map(rows.map(({ id, ...r }) => [id, r]));
}

export async function planningCustomerNames(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await q.select({ id: customers.id, name: customers.name }).from(customers)
    .where(and(eq(customers.companyId, companyId), inArray(customers.id, [...new Set(ids)])));
  return new Map(rows.map((r) => [r.id, r.name]));
}
