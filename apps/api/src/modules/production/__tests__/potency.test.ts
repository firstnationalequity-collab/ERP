// Potency adjustment and filler compensation (architecture §6), the pure calculation: every case by hand.
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { lotPotency, planRequirement, type RequirementLot, type RequirementMaterial } from '../potency';

const api = (theoreticalQty: string, assayBasis: 'AS_IS' | 'DRIED' = 'AS_IS'): RequirementMaterial => ({
  materialId: 'api',
  itemId: 'API',
  theoreticalQty,
  isApi: true,
  isFiller: false,
  assayBasis,
});
const filler = (theoreticalQty: string): RequirementMaterial => ({ materialId: 'fil', itemId: 'FIL', theoreticalQty, isApi: false, isFiller: true, assayBasis: null });
const other = (theoreticalQty: string): RequirementMaterial => ({ materialId: 'oth', itemId: 'OTH', theoreticalQty, isApi: false, isFiller: false, assayBasis: null });
const lot = (lotNo: string, available: string, assayPct: string | null = null, waterPct: string | null = null): RequirementLot => ({
  lotId: lotNo,
  lotNo,
  available,
  assayPct,
  waterPct,
});
const same = () => new Decimal(1);

describe('potency-adjusted API quantity', () => {
  it('assay 98.2 % (as is): 10 kg of API needs 10.1833 kg of the lot; the filler gives up the 0.1833 kg excess', () => {
    const [a, f] = planRequirement(
      [api('10.0000'), filler('50.0000')],
      new Map([
        ['API', [lot('L1', '100', '98.2')]],
        ['FIL', [lot('F1', '100')]],
      ]),
      same,
    );
    // 10 × 100 ÷ 98.2 = 10.18329…, rounded up so the batch is never short of active.
    expect(a).toMatchObject({ theoreticalQty: '10.0000', adjustedQty: '10.1833', shortQty: '0.0000', lots: [{ lotNo: 'L1', qty: '10.1833', potencyPct: '98.2000' }] });
    expect(f).toMatchObject({ theoreticalQty: '50.0000', adjustedQty: '49.8167', lots: [{ lotNo: 'F1', qty: '49.8167' }] });
  });

  it('dried basis: potency = assay × (100 − water) ÷ 100', () => {
    expect(lotPotency('DRIED', '99.5', '2.0')!.toFixed(4)).toBe('97.5100');
    expect(lotPotency('DRIED', '99.5', null)).toBeNull();
    expect(lotPotency('AS_IS', null, null)).toBeNull();
    const [a] = planRequirement([api('5', 'DRIED')], new Map([['API', [lot('L1', '100', '99.5', '2.0')]]]), same);
    // 5 × 100 ÷ 97.51 = 5.12768… → 5.1277
    expect(a).toMatchObject({ adjustedQty: '5.1277', lots: [{ potencyPct: '97.5100' }] });
  });

  it('spreads an API over FEFO lots of different assay, each lot giving the active still needed', () => {
    const [a] = planRequirement([api('10')], new Map([['API', [lot('OLD', '4', '95'), lot('NEW', '100', '100')]]]), same);
    // OLD: all 4 kg (3.8 kg active); NEW: 6.2 kg at 100 %.
    expect(a).toMatchObject({ adjustedQty: '10.2000', shortQty: '0.0000', lots: [{ lotNo: 'OLD', qty: '4.0000' }, { lotNo: 'NEW', qty: '6.2000' }] });
  });

  it('skips and reports API lots without an assay; reports what is still short', () => {
    const [a] = planRequirement([api('10')], new Map([['API', [lot('NOASSAY', '50'), lot('L2', '5', '100')]]]), same);
    expect(a).toMatchObject({ adjustedQty: '5.0000', shortQty: '5.0000', lotsWithoutAssay: ['NOASSAY'], lots: [{ lotNo: 'L2' }] });
  });

  it('converts the excess into the filler unit; refuses when no conversion or when the excess uses up the filler', () => {
    const mats = [api('10'), filler('50000')];
    const lots = new Map([['API', [lot('L1', '100', '98.2')]], ['FIL', [lot('F1', '100000')]]]);
    // API in kg, filler in g: 0.1833 kg = 183.3 g.
    expect(planRequirement(mats, lots, () => new Decimal(1000))[1]).toMatchObject({ adjustedQty: '49816.7000' });
    expect(() => planRequirement(mats, lots, () => null)).toThrow(expect.objectContaining({ code: 'FILLER_UNIT_MISMATCH' }));
    expect(() => planRequirement([api('10'), filler('0.1')], lots, same)).toThrow(expect.objectContaining({ code: 'FILLER_INSUFFICIENT' }));
  });

  it('other lines take their theoretical quantity FEFO and report a shortage', () => {
    const [o] = planRequirement([other('30')], new Map([['OTH', [lot('O1', '10'), lot('O2', '5')]]]), same);
    expect(o).toMatchObject({ adjustedQty: '30.0000', shortQty: '15.0000', lots: [{ lotNo: 'O1', qty: '10.0000' }, { lotNo: 'O2', qty: '5.0000' }] });
  });
});
