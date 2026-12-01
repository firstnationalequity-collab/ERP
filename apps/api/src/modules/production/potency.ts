// Material requirement of a batch with potency adjustment and filler compensation (architecture §6
// "Potency-adjusted API quantity"; build-plan M6 task 2). Pure: no I/O, decimal.js only (rule 10).
//
//   API line: lots are taken in FEFO order. A lot's potency is its assay (AS_IS) or assay × (100 − water) ÷ 100
//     (DRIED). From each lot the batch takes the quantity that supplies the active still needed:
//     qty = active needed × 100 ÷ potency, rounded UP to 4 decimals (the batch is never short of active), capped at
//     what the lot has free. adjusted = Σ qty; excess = adjusted − theoretical.
//     A lot without an assay (or water, for DRIED) cannot be used for an API line; it is reported, not taken.
//   Filler line (one per formula): theoretical − the sum of every API line's excess (in the filler's unit), so the
//     batch weight stays the same. FILLER_INSUFFICIENT when that leaves nothing.
//   Every other line: its theoretical quantity, FEFO.
// The operator never types these quantities.
import { Decimal } from 'decimal.js';
import type { AssayBasis } from '@albert/shared';
import { AppError } from '../../core/errors';

export interface RequirementMaterial {
  materialId: string;
  itemId: string;
  theoreticalQty: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
}

export interface RequirementLot {
  lotId: string;
  lotNo: string;
  /** What this batch may take from the lot (free stock), in the item's base unit. */
  available: string;
  assayPct: string | null;
  waterPct: string | null;
}

export interface PlannedLot {
  lotId: string;
  lotNo: string;
  qty: string;
  /** API lines: the potency used (%), 4 decimals; null for other lines. */
  potencyPct: string | null;
}

export interface MaterialRequirement {
  materialId: string;
  theoreticalQty: string;
  /** The quantity to dispense (potency-adjusted for API lines, compensated for the filler). */
  adjustedQty: string;
  lots: PlannedLot[];
  /** What the usable lots could not cover (API: estimated at 100 % potency); "0.0000" when covered. */
  shortQty: string;
  /** API lots skipped because their assay (or water, DRIED) is missing. */
  lotsWithoutAssay: string[];
}

const q4 = (d: Decimal) => d.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
const up4 = (d: Decimal) => d.toDecimalPlaces(4, Decimal.ROUND_UP);

/** The potency (%) of a lot for a line on this basis, or null when its values are missing. */
export function lotPotency(basis: AssayBasis, assayPct: string | null, waterPct: string | null): Decimal | null {
  if (assayPct === null) return null;
  const assay = new Decimal(assayPct);
  if (basis === 'AS_IS') return assay;
  if (waterPct === null) return null;
  return assay.times(new Decimal(100).minus(waterPct)).div(100);
}

function plainFefo(qty: Decimal, lots: readonly RequirementLot[]): { lots: PlannedLot[]; short: Decimal } {
  let remaining = qty;
  const picks: PlannedLot[] = [];
  for (const lot of lots) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, lot.available);
    if (take.gt(0)) {
      picks.push({ lotId: lot.lotId, lotNo: lot.lotNo, qty: q4(take), potencyPct: null });
      remaining = remaining.minus(take);
    }
  }
  return { lots: picks, short: Decimal.max(remaining, 0) };
}

function apiFefo(m: RequirementMaterial, lots: readonly RequirementLot[]): { requirement: MaterialRequirement; activeSupplied: Decimal } {
  const basis = m.assayBasis ?? 'AS_IS';
  let activeNeeded = new Decimal(m.theoreticalQty);
  const picks: PlannedLot[] = [];
  const withoutAssay: string[] = [];
  let adjusted = new Decimal(0);
  for (const lot of lots) {
    if (activeNeeded.lte(0)) break;
    const potency = lotPotency(basis, lot.assayPct, lot.waterPct);
    if (potency === null || potency.lte(0)) {
      withoutAssay.push(lot.lotNo);
      continue;
    }
    const want = up4(activeNeeded.times(100).div(potency));
    const take = Decimal.min(want, lot.available);
    if (take.lte(0)) continue;
    picks.push({ lotId: lot.lotId, lotNo: lot.lotNo, qty: q4(take), potencyPct: q4(potency) });
    adjusted = adjusted.plus(take);
    activeNeeded = activeNeeded.minus(take.times(potency).div(100));
  }
  const requirement: MaterialRequirement = {
    materialId: m.materialId,
    theoreticalQty: m.theoreticalQty,
    adjustedQty: q4(adjusted),
    lots: picks,
    // Still needed active, shown at 100 % potency (the lot that will cover it is not known yet).
    shortQty: q4(up4(Decimal.max(activeNeeded, 0))),
    lotsWithoutAssay: withoutAssay,
  };
  return { requirement, activeSupplied: new Decimal(m.theoreticalQty).minus(activeNeeded) };
}

/**
 * The requirement of every material line. `lotsByMaterial`: the lots each line may use (by material id), FEFO order.
 * `fillerFactor(apiItemId)`: how many filler base units one API base unit is (null: not convertible).
 * An API line that is short takes off the filler only the excess of what was planned so far.
 */
export function planRequirement(
  materials: readonly RequirementMaterial[],
  lotsByMaterial: ReadonlyMap<string, readonly RequirementLot[]>,
  fillerFactor: (apiItemId: string) => Decimal | null,
): MaterialRequirement[] {
  const result = new Map<string, MaterialRequirement>();
  let excessInFiller = new Decimal(0);
  const filler = materials.find((m) => m.isFiller);
  for (const m of materials.filter((x) => x.isApi)) {
    const { requirement: r, activeSupplied } = apiFefo(m, lotsByMaterial.get(m.materialId) ?? []);
    result.set(m.materialId, r);
    // The extra mass the potency adds: adjusted − the active it stands for (never more than the theoretical).
    const excess = new Decimal(r.adjustedQty).minus(Decimal.min(m.theoreticalQty, activeSupplied));
    if (filler && excess.gt(0)) {
      const factor = fillerFactor(m.itemId);
      if (factor === null) {
        throw new AppError('FILLER_UNIT_MISMATCH', 'The API excess cannot be taken off the filler: no unit conversion from the API to the filler', {
          apiItemId: m.itemId,
          fillerItemId: filler.itemId,
        });
      }
      excessInFiller = excessInFiller.plus(excess.times(factor));
    }
  }
  for (const m of materials.filter((x) => !x.isApi)) {
    let qty = new Decimal(m.theoreticalQty);
    if (m.isFiller) {
      qty = new Decimal(q4(qty.minus(excessInFiller)));
      if (qty.lte(0)) {
        throw new AppError('FILLER_INSUFFICIENT', `The API excess (${q4(excessInFiller)}) uses up the filler (${m.theoreticalQty})`, {
          fillerItemId: m.itemId,
          theoreticalQty: m.theoreticalQty,
          excess: q4(excessInFiller),
        });
      }
    }
    const picked = plainFefo(qty, lotsByMaterial.get(m.materialId) ?? []);
    result.set(m.materialId, {
      materialId: m.materialId,
      theoreticalQty: m.theoreticalQty,
      adjustedQty: q4(qty),
      lots: picked.lots,
      shortQty: q4(picked.short),
      lotsWithoutAssay: [],
    });
  }
  return materials.map((m) => result.get(m.materialId)!);
}
