// Planning / MRP (/api/v1/prod/forecasts, /api/v1/prod/plans; PLN-01, 03, 04, owner 2026-12-05; 0107).
// Demand = confirmed sales orders + an optional forecast per product per month (the larger counts per month). A plan is
// a read-only snapshot; from it the Planner creates DRAFT requisitions and PLANNED batches. Quantities as strings.
import { z } from 'zod';
import { RequestingDepartment } from '../../enums';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const month = z.string().regex(/^\d{4}-\d{2}-01$/, 'Month: YYYY-MM-01');
const notes = z.string().trim().min(1).max(500).nullable().optional();

/** Forecast quantity in the FG item's base unit, NUMERIC(18,4), zero or more (0 = no forecast). */
export const SetForecastRequest = z
  .object({ productId: id, month, qty: decimalString(14, 4, 'Forecast quantity'), notes })
  .strict();
export type SetForecastRequest = z.infer<typeof SetForecastRequest>;

export const ForecastQuery = z.object({ from: month.optional(), productId: id.optional() }).strict();
export type ForecastQuery = z.infer<typeof ForecastQuery>;

export interface ForecastDto {
  id: string;
  productId: string;
  productCode: string;
  productName: string;
  uomCode: string;
  month: string;
  qty: string;
  notes: string | null;
  updatedBy: string;
  updatedAt: string;
}

/** Generate a plan for the current month and the next (months − 1). */
export const GeneratePlanRequest = z.object({ months: z.number().int().min(1).max(12), notes }).strict();
export type GeneratePlanRequest = z.infer<typeof GeneratePlanRequest>;

/** Create DRAFT requisitions (one, for the department) from the plan's own-material shortfalls. */
export const PlanRequisitionRequest = z.object({ department: z.enum(RequestingDepartment) }).strict();
export type PlanRequisitionRequest = z.infer<typeof PlanRequisitionRequest>;

export interface PlanProductDto {
  id: string;
  productId: string;
  productCode: string;
  productName: string;
  customerName: string | null;
  uomCode: string;
  formulaVersion: number | null;
  orderDemand: string;
  forecastDemand: string;
  demand: string;
  releasedStock: string;
  pendingStock: string;
  openBatches: string;
  netRequirement: string;
  /** FG units one batch of the approved formula gives (base unit). */
  batchOutput: string | null;
  plannedBatches: number;
  neededBy: string | null;
  plannedDate: string | null;
  /** Why no batches could be planned (no approved formula, unit not convertible). */
  problem: string | null;
  /** Production orders created from this line. */
  orders: { id: string; batchNo: string; status: string }[];
}

export interface PlanMaterialDto {
  id: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  itemType: string;
  uomCode: string;
  /** NULL: Albert's material. Otherwise the toll customer who supplies it (no requisition; the customer is asked). */
  supplierCustomerId: string | null;
  supplierCustomerName: string | null;
  grossQty: string;
  approvedQty: string;
  quarantineQty: string;
  openPoQty: string;
  openPrQty: string;
  customerStockQty: string;
  shortfallQty: string;
  neededBy: string | null;
}

export interface PlanSummaryDto {
  id: string;
  docNo: string;
  planDate: string;
  horizonFrom: string;
  horizonTo: string;
  leadDays: number;
  notes: string | null;
  prId: string | null;
  prDocNo: string | null;
  createdBy: string;
  createdAt: string;
  products: number;
  shortfalls: number;
}

export interface PlanDto extends PlanSummaryDto {
  productLines: PlanProductDto[];
  materials: PlanMaterialDto[];
}
