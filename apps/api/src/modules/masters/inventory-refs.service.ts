// Master data the inventory module (stock adjustments, cycle counts; core enhancement 4, 0078) reads, exported so it
// never reads master tables itself (CLAUDE.md "Modules talk to each other only through exported service functions").
import type { Queryable } from '../../db/client';
import { productionItemNames } from './production-refs.service';
import { purchLocations, type PurchLocationRef } from './purch-refs.service';

export type InventoryLocationRef = PurchLocationRef;

/** Code, name and base unit code of items, by id. */
export const inventoryItemNames = (q: Queryable, companyId: string, itemIds: string[]) => productionItemNames(q, companyId, itemIds);

/** Locations by id (code, warehouse). */
export async function inventoryLocations(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, InventoryLocationRef>> {
  return purchLocations(q, companyId, [...new Set(ids)]);
}
