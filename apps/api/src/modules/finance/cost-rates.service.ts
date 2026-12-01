// Cost rates per production line (M6 task 6; 0059; decisions 2026-12-01 M6 defaults): the Finance Manager
// (fin.cost_rate.manage) keeps dated rates per line — machine-hour rate, labour-hour rate, overhead % of machine +
// labour. A rate starts today or later; once in force (starts today or earlier) it never changes (COST_RATE_IN_FORCE):
// a later dated rate replaces it. Production costs a batch with costRatesOn() at the close date (rates in force that
// day) and stores the rate row it used. The database re-checks each rule (fin.guard_cost_rates).
import { Decimal } from 'decimal.js';
import type { CostRateDto, CostRateQuery, CreateCostRateRequest, UpdateCostRateRequest } from '@albert/shared';
import { db, withTransaction, type Queryable } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';
import { productionLineRefs } from '../masters/production-refs.service';
import * as repo from './cost-rates.repo';

const ddmmyyyy = (d: string) => d.split('-').reverse().join('-');

export interface CostRateInForce {
  id: string;
  productionLineId: string;
  effectiveFrom: string;
  machineRate: string;
  labourRate: string;
  overheadPct: string;
}

/**
 * For production, inside its transaction: each line's rate in force on `date` (the latest starting on or before it).
 * A line with no rate is missing from the map; the caller refuses with COST_RATE_MISSING.
 */
export async function costRatesOn(q: Queryable, companyId: string, lineIds: string[], date: string): Promise<Map<string, CostRateInForce>> {
  const out = new Map<string, CostRateInForce>();
  for (const r of await repo.ratesUpTo(q, companyId, [...new Set(lineIds)], date)) {
    if (out.has(r.productionLineId)) continue; // newest first per line
    out.set(r.productionLineId, {
      id: r.id,
      productionLineId: r.productionLineId,
      effectiveFrom: r.effectiveFrom,
      machineRate: r.machineRate,
      labourRate: r.labourRate,
      overheadPct: r.overheadPct,
    });
  }
  return out;
}

export async function listCostRates(auth: AuthContext, query: CostRateQuery): Promise<CostRateDto[]> {
  const rows = await repo.listCostRates(db, auth.companyId, query.productionLineId);
  const lines = await productionLineRefs(db, auth.companyId, rows.map((r) => r.productionLineId));
  const names = await userNames(db, rows.map((r) => r.updatedBy));
  const today = companyToday();
  const inForce = await costRatesOn(db, auth.companyId, [...new Set(rows.map((r) => r.productionLineId))], today);
  return rows.map((r) => ({
    id: r.id,
    productionLineId: r.productionLineId,
    lineCode: lines.get(r.productionLineId)?.code ?? '',
    lineName: lines.get(r.productionLineId)?.name ?? '',
    effectiveFrom: r.effectiveFrom,
    machineRate: r.machineRate,
    labourRate: r.labourRate,
    overheadPct: r.overheadPct,
    notes: r.notes,
    inForce: inForce.get(r.productionLineId)?.id === r.id,
    locked: r.effectiveFrom <= today,
    updatedBy: names.get(r.updatedBy) ?? '',
    updatedAt: r.updatedAt.toISOString(),
  }));
}

const rateValues = (input: UpdateCostRateRequest) => ({
  machineRate: new Decimal(input.machineRate).toFixed(6),
  labourRate: new Decimal(input.labourRate).toFixed(6),
  overheadPct: new Decimal(input.overheadPct).toFixed(4),
  notes: input.notes?.trim() || null,
});

export async function createCostRate(auth: AuthContext, input: CreateCostRateRequest): Promise<CostRateDto> {
  const id = await withTransaction(txContext(auth), async (tx) => {
    const line = (await productionLineRefs(tx, auth.companyId, [input.productionLineId])).get(input.productionLineId);
    if (!line) throw new AppError('VALIDATION_FAILED', 'Production line does not exist', { field: 'productionLineId' });
    if (input.effectiveFrom < companyToday()) {
      throw new AppError('VALIDATION_FAILED', 'A cost rate starts today or later, never in the past', { field: 'effectiveFrom' });
    }
    if (await repo.findByLineAndDate(tx, auth.companyId, line.id, input.effectiveFrom)) {
      throw new AppError('ALREADY_EXISTS', `Line ${line.code} already has a rate from ${ddmmyyyy(input.effectiveFrom)}`, { field: 'effectiveFrom' });
    }
    return repo.insertCostRate(tx, { productionLineId: line.id, effectiveFrom: input.effectiveFrom, ...rateValues(input) });
  });
  return one(auth, id);
}

/** Corrects a rate that is not in force yet (starts after today). */
export async function updateCostRate(auth: AuthContext, id: string, input: UpdateCostRateRequest): Promise<CostRateDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const row = await repo.findCostRate(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'Cost rate not found');
    if (row.effectiveFrom <= companyToday()) {
      throw new AppError('COST_RATE_IN_FORCE', `The rate from ${ddmmyyyy(row.effectiveFrom)} is in force and never changes; enter a new rate from a later date`);
    }
    await repo.updateCostRate(tx, id, rateValues(input));
  });
  return one(auth, id);
}

async function one(auth: AuthContext, id: string): Promise<CostRateDto> {
  const row = await repo.findCostRate(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Cost rate not found');
  const dto = (await listCostRates(auth, { productionLineId: row.productionLineId })).find((r) => r.id === id);
  if (!dto) throw new AppError('NOT_FOUND', 'Cost rate not found');
  return dto;
}
