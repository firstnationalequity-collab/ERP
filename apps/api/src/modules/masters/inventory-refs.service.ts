// Master data the inventory module (stock adjustments, cycle counts; core enhancement 4, 0078) reads, exported so it
// never reads master tables itself (CLAUDE.md "Modules talk to each other only through exported service functions").
import { and, eq, inArray } from 'drizzle-orm';
import type { ItemType } from '@albert/shared';
import type { Queryable } from '../../db/client';
import { items } from '../../db/schema/masters';
import { productionItemNames } from './production-refs.service';
import { purchLocations, type PurchLocationRef } from './purch-refs.service';

export type InventoryLocationRef = PurchLocationRef;

/** Code, name and base unit code of items, by id. */
export const inventoryItemNames = (q: Queryable, companyId: string, itemIds: string[]) => productionItemNames(q, companyId, itemIds);

/** Locations by id (code, warehouse). */
export async function inventoryLocations(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, InventoryLocationRef>> {
  return purchLocations(q, companyId, [...new Set(ids)]);
}

/** Item type by item id (stock adjustments: GMP items add the QA Manager step; owner 2026-12-04). */
export async function inventoryItemTypes(q: Queryable, companyId: string, itemIds: string[]): Promise<Map<string, ItemType>> {
  if (itemIds.length === 0) return new Map();
  const rows = await q
    .select({ id: items.id, type: items.type })
    .from(items)
    .where(and(eq(items.companyId, companyId), inArray(items.id, [...new Set(itemIds)])));
  return new Map(rows.map((r) => [r.id, r.type]));
}
