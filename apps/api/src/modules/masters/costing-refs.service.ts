// Master data the costing engine needs (approved formula of a product, unit conversion factors), exported so no
// other module or engine reads master tables itself (CLAUDE.md "Modules talk to each other only through exported
// service functions"). Read-only; runs inside the caller's query or transaction; no permission checks here.
import { Decimal } from 'decimal.js';
import { and, asc, eq, isNull, or } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { items, masterFormulaLines, masterFormulas, products, uomConversions, uoms } from '../../db/schema/masters';

export interface FormulaMaterialRef {
  itemId: string;
  code: string;
  name: string;
  type: (typeof items.$inferSelect)['type'];
  baseUomId: string;
  baseUomCode: string;
  qtyPerBatch: string;
  uomId: string;
}

export interface ApprovedFormulaRef {
  id: string;
  version: number;
  batchSize: string;
  batchUomId: string;
  lines: FormulaMaterialRef[];
}

/** The APPROVED master formula of a product (by the product's FG item id), or null when it has none. */
export async function approvedFormulaOf(q: Queryable, companyId: string, productItemId: string): Promise<ApprovedFormulaRef | null> {
  const [f] = await q
    .select({ id: masterFormulas.id, version: masterFormulas.version, batchSize: masterFormulas.batchSize, batchUomId: masterFormulas.batchUomId })
    .from(masterFormulas)
    .innerJoin(products, eq(products.id, masterFormulas.productId))
    .where(and(eq(masterFormulas.companyId, companyId), eq(products.itemId, productItemId), eq(masterFormulas.status, 'APPROVED')));
  if (!f) return null;
  const lines = await q
    .select({
      itemId: items.id,
      code: items.code,
      name: items.name,
      type: items.type,
      baseUomId: items.baseUomId,
      baseUomCode: uoms.code,
      qtyPerBatch: masterFormulaLines.qtyPerBatch,
      uomId: masterFormulaLines.uomId,
    })
    .from(masterFormulaLines)
    .innerJoin(items, eq(items.id, masterFormulaLines.itemId))
    .innerJoin(uoms, eq(uoms.id, items.baseUomId))
    .where(eq(masterFormulaLines.formulaId, f.id))
    .orderBy(asc(masterFormulaLines.lineNo));
  return { ...f, lines };
}

/**
 * How many `toUomId` make one `fromUomId` of this item: 1 when the same unit, else an active direct conversion
 * (either direction, as master.mrp_ceiling does). Null when none links them.
 */
export async function unitFactor(q: Queryable, companyId: string, itemId: string, fromUomId: string, toUomId: string): Promise<Decimal | null> {
  if (fromUomId === toUomId) return new Decimal(1);
  const rows = await q
    .select({ itemId: uomConversions.itemId, fromUomId: uomConversions.fromUomId, factor: uomConversions.factor })
    .from(uomConversions)
    .where(
      and(
        eq(uomConversions.companyId, companyId),
        eq(uomConversions.isActive, true),
        or(isNull(uomConversions.itemId), eq(uomConversions.itemId, itemId)),
        or(
          and(eq(uomConversions.fromUomId, fromUomId), eq(uomConversions.toUomId, toUomId)),
          and(eq(uomConversions.fromUomId, toUomId), eq(uomConversions.toUomId, fromUomId)),
        ),
      ),
    );
  // Same order as master.mrp_ceiling: the direct direction before the inverse; item-specific before general.
  rows.sort((a, b) => Number(a.fromUomId !== fromUomId) - Number(b.fromUomId !== fromUomId) || Number(a.itemId === null) - Number(b.itemId === null));
  const best = rows[0];
  if (!best) return null;
  return best.fromUomId === fromUomId ? new Decimal(best.factor) : new Decimal(1).div(best.factor);
}
