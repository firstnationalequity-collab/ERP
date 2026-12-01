// Cost rates per production line (/api/v1/fin/cost-rates; M6 task 6; 0059), kept by the Finance Manager
// (fin.cost_rate.manage). Conversion cost at batch close = machine hours × machine rate + labour hours × labour rate,
// + overhead % of (machine + labour) (decisions 2026-12-01 M6 defaults). A rate starts today or later and, once in
// force, never changes: a later dated rate replaces it. Rates travel as decimal strings (rule 10).
import { z } from 'zod';
import { decimalString, unitRate } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');

const rateFields = {
  /** PKR per machine hour, NUMERIC(18,6). */
  machineRate: unitRate('Machine-hour rate'),
  /** PKR per labour hour, NUMERIC(18,6). */
  labourRate: unitRate('Labour-hour rate'),
  /** Overhead % applied to machine + labour cost, NUMERIC(9,4), 0..1000. */
  overheadPct: decimalString(4, 4, 'Overhead %').refine((v) => Number(v) <= 1000, 'Overhead % is at most 1000'),
  notes: z.string().trim().max(500).nullable().optional(),
};

export const CreateCostRateRequest = z
  .object({ productionLineId: id, effectiveFrom: isoDate, ...rateFields })
  .strict();
export type CreateCostRateRequest = z.infer<typeof CreateCostRateRequest>;

/** Only a rate that is not yet in force (starts after today) is corrected. */
export const UpdateCostRateRequest = z.object(rateFields).strict();
export type UpdateCostRateRequest = z.infer<typeof UpdateCostRateRequest>;

export const CostRateQuery = z.object({ productionLineId: id.optional() });
export type CostRateQuery = z.infer<typeof CostRateQuery>;

export interface CostRateDto {
  id: string;
  productionLineId: string;
  lineCode: string;
  lineName: string;
  effectiveFrom: string;
  machineRate: string;
  labourRate: string;
  overheadPct: string;
  notes: string | null;
  /** In force today: the latest rate of its line starting today or earlier. */
  inForce: boolean;
  /** Starts today or earlier: never changes. */
  locked: boolean;
  updatedBy: string;
  updatedAt: string;
}
