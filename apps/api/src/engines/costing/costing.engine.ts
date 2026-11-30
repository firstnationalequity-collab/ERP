// Costing engine (read-only). Formula cost of a product for the quotation cost sheet (0048; owner request
// 30-11-2026, details agent defaults PENDING OWNER):
//   RM and PM per 1,000 of the line's unit = Σ over the APPROVED master formula's lines of
//     qty per batch (in the material's base unit) × 1,000 × (batch units per line unit) / batch size
//     × the actual unit cost of the material's latest received lot (own lots; reversed receipts left out). Owner
//     30-11-2026: the lot's cost = receipt price + capitalised landed cost (duty, freight, ...) + later landed-cost
//     bills / corrections that went into the lot (inv.lots.unit_cost); not the receipt price alone.
//   PM = materials of type PM; RM = every other material (RM, API, EXCIPIENT, ...).
//   A bucket is left blank (null) and marked in `gaps` when any of its materials was never received or no unit
//   conversion, or when it has no materials. Whole sheet blank: no approved formula, no conversion from the line's
//   unit to the batch unit, or a currency other than PKR (receipt costs are PKR).
// Writes nothing; posts nothing.
import { Decimal } from 'decimal.js';
import type { CostBucket, CostGap, FormulaCostDto, FormulaCostMaterialDto } from '@albert/shared';
import type { Queryable } from '../../db/client';
import { approvedFormulaOf, unitFactor } from '../../modules/masters/costing-refs.service';
import { latestLotCosts } from '../inventory';

export interface FormulaCostInput {
  /** The product's FG item. */
  itemId: string;
  /** The quotation line's unit. */
  uomId: string;
  currency: string;
  /** Receipts on or before this day count. */
  on: string;
}

const money = (v: Decimal) => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
const blank = (gaps: CostGap[], formula: { id: string; version: number } | null = null): FormulaCostDto => ({
  formulaId: formula?.id ?? null,
  formulaVersion: formula?.version ?? null,
  rmCost: null,
  pmCost: null,
  gaps,
  materials: [],
});

export const bucketOf = (itemType: string): CostBucket => (itemType === 'PM' ? 'PM' : 'RM');

export async function formulaCostPer1000(q: Queryable, companyId: string, input: FormulaCostInput): Promise<FormulaCostDto> {
  if (input.currency !== 'PKR') return blank([{ code: 'CURRENCY_NOT_PKR' }]);
  const formula = await approvedFormulaOf(q, companyId, input.itemId);
  if (!formula) return blank([{ code: 'NO_APPROVED_FORMULA' }]);
  // Batch units in one line unit (e.g. 1 PACK10 = 10 TAB).
  const perLineUnit = await unitFactor(q, companyId, input.itemId, input.uomId, formula.batchUomId);
  if (!perLineUnit) return blank([{ code: 'UNIT_NOT_CONVERTIBLE' }], formula);
  const scale = perLineUnit.times(1000).div(formula.batchSize);

  const receipts = await latestLotCosts(q, companyId, formula.lines.map((l) => l.itemId), input.on);
  const gaps: CostGap[] = [];
  const totals: Record<CostBucket, Decimal> = { RM: new Decimal(0), PM: new Decimal(0) };
  const complete: Record<CostBucket, boolean> = { RM: true, PM: true };
  const seen: Record<CostBucket, boolean> = { RM: false, PM: false };
  const materials: FormulaCostMaterialDto[] = [];
  for (const l of formula.lines) {
    const bucket = bucketOf(l.type);
    seen[bucket] = true;
    const receipt = receipts.get(l.itemId);
    const toBase = await unitFactor(q, companyId, l.itemId, l.uomId, l.baseUomId);
    const qty = toBase ? new Decimal(l.qtyPerBatch).times(toBase).times(scale) : null;
    if (!toBase) gaps.push({ code: 'UNIT_NOT_CONVERTIBLE', bucket, itemId: l.itemId, itemCode: l.code });
    if (!receipt) gaps.push({ code: 'NO_RECEIPT_COST', bucket, itemId: l.itemId, itemCode: l.code });
    const cost = qty && receipt ? qty.times(receipt.unitCost) : null;
    if (cost) totals[bucket] = totals[bucket].plus(cost);
    else complete[bucket] = false;
    materials.push({
      itemId: l.itemId,
      itemCode: l.code,
      itemName: l.name,
      bucket,
      qtyPer1000: qty ? qty.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6) : null,
      baseUomCode: l.baseUomCode,
      unitCost: receipt?.unitCost ?? null,
      receiptUnitCost: receipt?.receiptUnitCost ?? null,
      receiptDate: receipt?.date ?? null,
      lotNo: receipt?.lotNo ?? null,
      cost: cost ? money(cost) : null,
    });
  }
  for (const bucket of ['RM', 'PM'] as const) {
    if (!seen[bucket]) {
      gaps.push({ code: 'NO_MATERIALS', bucket });
      complete[bucket] = false;
    }
  }
  return {
    formulaId: formula.id,
    formulaVersion: formula.version,
    rmCost: complete.RM ? money(totals.RM) : null,
    pmCost: complete.PM ? money(totals.PM) : null,
    gaps,
    materials,
  };
}
