// Master data the production module needs (product, its APPROVED master formula with the API / filler flags,
// item and unit names), exported so production never reads master tables itself (CLAUDE.md "Modules talk to each
// other only through exported service functions"). Read-only; runs inside the caller's query or transaction.
// Also the routing of a formula version and the production lines (0056).
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { AssayBasis, ItemStatus, MaterialSupplier } from '@albert/shared';
import type { Queryable } from '../../db/client';
import { formulaStageIpcChecks, items, masterFormulaLines, masterFormulaStages, masterFormulas, productionLines, products, uoms } from '../../db/schema/masters';

export interface ProductionProductRef {
  id: string;
  itemId: string;
  code: string;
  name: string;
  itemStatus: ItemStatus;
  isActive: boolean;
  customerId: string | null;
}

export interface ProductionFormulaLineRef {
  id: string;
  lineNo: number;
  itemId: string;
  baseUomId: string;
  qtyPerBatch: string;
  uomId: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
  suppliedBy: MaterialSupplier | null;
}

export interface ProductionFormulaRef {
  id: string;
  version: number;
  status: string;
  batchSize: string;
  batchUomId: string;
  /** 0057: the product's yield range; null when the version has none. */
  yieldMinPct: string | null;
  yieldMaxPct: string | null;
  lines: ProductionFormulaLineRef[];
}

export async function productionProduct(q: Queryable, companyId: string, productId: string): Promise<ProductionProductRef | null> {
  const [p] = await q
    .select({
      id: products.id,
      itemId: products.itemId,
      code: items.code,
      name: items.name,
      itemStatus: items.status,
      isActive: products.isActive,
      customerId: products.customerId,
    })
    .from(products)
    .innerJoin(items, eq(items.id, products.itemId))
    .where(and(eq(products.companyId, companyId), eq(products.id, productId)));
  return p ?? null;
}

async function formulaLines(q: Queryable, formulaId: string): Promise<ProductionFormulaLineRef[]> {
  return q
    .select({
      id: masterFormulaLines.id,
      lineNo: masterFormulaLines.lineNo,
      itemId: masterFormulaLines.itemId,
      baseUomId: items.baseUomId,
      qtyPerBatch: masterFormulaLines.qtyPerBatch,
      uomId: masterFormulaLines.uomId,
      isApi: masterFormulaLines.isApi,
      isFiller: masterFormulaLines.isFiller,
      assayBasis: masterFormulaLines.assayBasis,
      suppliedBy: masterFormulaLines.suppliedBy,
    })
    .from(masterFormulaLines)
    .innerJoin(items, eq(items.id, masterFormulaLines.itemId))
    .where(eq(masterFormulaLines.formulaId, formulaId))
    .orderBy(asc(masterFormulaLines.lineNo));
}

const formulaHeader = {
  id: masterFormulas.id,
  version: masterFormulas.version,
  status: masterFormulas.status,
  batchSize: masterFormulas.batchSize,
  batchUomId: masterFormulas.batchUomId,
  yieldMinPct: masterFormulas.yieldMinPct,
  yieldMaxPct: masterFormulas.yieldMaxPct,
};

/** The product's APPROVED master formula with its lines, or null when it has none. */
export async function approvedProductionFormula(q: Queryable, companyId: string, productId: string): Promise<ProductionFormulaRef | null> {
  const [f] = await q
    .select(formulaHeader)
    .from(masterFormulas)
    .where(and(eq(masterFormulas.companyId, companyId), eq(masterFormulas.productId, productId), eq(masterFormulas.status, 'APPROVED')));
  return f ? { ...f, lines: await formulaLines(q, f.id) } : null;
}

/** A formula by id (any status), with its lines. */
export async function productionFormula(q: Queryable, companyId: string, formulaId: string): Promise<ProductionFormulaRef | null> {
  const [f] = await q
    .select(formulaHeader)
    .from(masterFormulas)
    .where(and(eq(masterFormulas.companyId, companyId), eq(masterFormulas.id, formulaId)));
  return f ? { ...f, lines: await formulaLines(q, f.id) } : null;
}

/** Code, name and base unit code of items, by id. */
export async function productionItemNames(
  q: Queryable,
  companyId: string,
  itemIds: string[],
): Promise<Map<string, { code: string; name: string; uomCode: string }>> {
  if (itemIds.length === 0) return new Map();
  const rows = await q
    .select({ id: items.id, code: items.code, name: items.name, uomCode: uoms.code })
    .from(items)
    .innerJoin(uoms, eq(uoms.id, items.baseUomId))
    .where(and(eq(items.companyId, companyId), inArray(items.id, [...new Set(itemIds)])));
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name, uomCode: r.uomCode }]));
}

/** The printed PM items among these ids (0098). */
export async function productionPrintedItemIds(q: Queryable, companyId: string, itemIds: string[]): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const rows = await q
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.companyId, companyId), inArray(items.id, [...new Set(itemIds)]), eq(items.type, 'PM'), eq(items.isPrinted, true)));
  return new Set(rows.map((r) => r.id));
}

/** Unit codes by id. */
export async function productionUomCodes(q: Queryable, companyId: string, uomIds: string[]): Promise<Map<string, string>> {
  if (uomIds.length === 0) return new Map();
  const rows = await q.select({ id: uoms.id, code: uoms.code }).from(uoms).where(and(eq(uoms.companyId, companyId), inArray(uoms.id, [...new Set(uomIds)])));
  return new Map(rows.map((r) => [r.id, r.code]));
}

// ---------------------------------------------------------------- routing and production lines (0056)

export interface ProductionStageRef {
  id: string;
  stageNo: number;
  name: string;
  instructions: string | null;
  lineClearanceRequired: boolean;
  ipcRequired: boolean;
}

/** The routing (stages) of a formula version, in stage order. */
export async function productionFormulaStages(q: Queryable, companyId: string, formulaId: string): Promise<ProductionStageRef[]> {
  return q
    .select({
      id: masterFormulaStages.id,
      stageNo: masterFormulaStages.stageNo,
      name: masterFormulaStages.name,
      instructions: masterFormulaStages.instructions,
      lineClearanceRequired: masterFormulaStages.lineClearanceRequired,
      ipcRequired: masterFormulaStages.ipcRequired,
    })
    .from(masterFormulaStages)
    .where(and(eq(masterFormulaStages.companyId, companyId), eq(masterFormulaStages.formulaId, formulaId)))
    .orderBy(asc(masterFormulaStages.stageNo));
}

export interface ProductionIpcCheckRef {
  id: string;
  formulaStageId: string;
  seq: number;
  name: string;
  unit: string | null;
  lowerLimit: string | null;
  upperLimit: string | null;
}

/** The IPC checks with limits of formula stages (0092), in seq order. */
export async function formulaStageIpcCheckRefs(q: Queryable, companyId: string, formulaStageIds: string[]): Promise<ProductionIpcCheckRef[]> {
  if (formulaStageIds.length === 0) return [];
  return q
    .select({
      id: formulaStageIpcChecks.id,
      formulaStageId: formulaStageIpcChecks.formulaStageId,
      seq: formulaStageIpcChecks.seq,
      name: formulaStageIpcChecks.name,
      unit: formulaStageIpcChecks.unit,
      lowerLimit: formulaStageIpcChecks.lowerLimit,
      upperLimit: formulaStageIpcChecks.upperLimit,
    })
    .from(formulaStageIpcChecks)
    .where(and(eq(formulaStageIpcChecks.companyId, companyId), inArray(formulaStageIpcChecks.formulaStageId, formulaStageIds)))
    .orderBy(asc(formulaStageIpcChecks.formulaStageId), asc(formulaStageIpcChecks.seq));
}

export interface ProductionLineRef {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
}

/** Production lines by id. */
export async function productionLineRefs(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, ProductionLineRef>> {
  if (ids.length === 0) return new Map();
  const rows = await q
    .select({ id: productionLines.id, code: productionLines.code, name: productionLines.name, isActive: productionLines.isActive })
    .from(productionLines)
    .where(and(eq(productionLines.companyId, companyId), inArray(productionLines.id, [...new Set(ids)])));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Active production lines, by code (for the floor's line picker; Operators hold prod.view, not master.view). */
export async function activeProductionLines(q: Queryable, companyId: string): Promise<ProductionLineRef[]> {
  return q
    .select({ id: productionLines.id, code: productionLines.code, name: productionLines.name, isActive: productionLines.isActive })
    .from(productionLines)
    .where(and(eq(productionLines.companyId, companyId), eq(productionLines.isActive, true)))
    .orderBy(asc(productionLines.code));
}

export interface ProductionOutputItemRef {
  id: string;
  code: string;
  baseUomId: string;
  /** FG shelf life in months (owner 2026-12-01; 0058). */
  shelfLifeMonths: number | null;
}

/** The FG item an output books into (0057): base unit and shelf life in months (0058). */
export async function productionOutputItem(q: Queryable, companyId: string, itemId: string): Promise<ProductionOutputItemRef | null> {
  const [i] = await q
    .select({ id: items.id, code: items.code, baseUomId: items.baseUomId, shelfLifeMonths: items.shelfLifeMonths })
    .from(items)
    .where(and(eq(items.companyId, companyId), eq(items.id, itemId)));
  return i ?? null;
}
