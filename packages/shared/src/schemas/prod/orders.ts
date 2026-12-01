// Production orders (batches) and their material requirement (/api/v1/prod/orders). M6 task 1; 0052.
// The batch takes the product's APPROVED master formula; quantities are computed (potency-adjusted for API lines,
// filler compensated), never typed. Status changes are action endpoints (release, cancel: task 2).
// Quantities travel as decimal strings, never JS numbers (rule 10).
import { z } from 'zod';
import type { AssayBasis, BatchStatus } from '../../enums';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const batchSize = decimalString(14, 4, 'Batch size').refine((v) => /[1-9]/.test(v), 'Batch size must be above zero');

export const CreateProductionOrderRequest = z
  .object({
    productId: id,
    /** In the formula's batch unit; omitted = the formula's batch size. */
    batchSize: batchSize.optional(),
    plannedDate: isoDate,
    salesOrderLineId: id.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
  })
  .strict();
export type CreateProductionOrderRequest = z.infer<typeof CreateProductionOrderRequest>;

/** A PLANNED batch only: size, date, link and notes (the product never changes). */
export const UpdateProductionOrderRequest = CreateProductionOrderRequest.omit({ productId: true });
export type UpdateProductionOrderRequest = z.infer<typeof UpdateProductionOrderRequest>;

export const ProductionOrderListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
  status: z.string().trim().max(30).optional(),
  productId: id.optional(),
});
export type ProductionOrderListQuery = z.infer<typeof ProductionOrderListQuery>;

// ---------------------------------------------------------------- responses

export interface ProductionOrderMaterialDto {
  id: string;
  lineNo: number;
  itemId: string;
  itemCode: string;
  itemName: string;
  uomCode: string;
  theoreticalQty: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
}

export interface ProductionOrderDto {
  id: string;
  batchNo: string;
  productId: string;
  productCode: string;
  productName: string;
  formulaId: string;
  formulaVersion: number;
  batchSize: string;
  batchUomCode: string;
  plannedDate: string;
  customerId: string | null;
  customerName: string | null;
  salesOrderLineId: string | null;
  notes: string | null;
  status: BatchStatus;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  releasedBy: string | null;
  releasedAt: string | null;
  materials: ProductionOrderMaterialDto[];
}

export interface RequirementLotDto {
  lotId: string;
  lotNo: string;
  qty: string;
  /** API lines: the lot's potency (%) used. */
  potencyPct: string | null;
  expiryDate: string | null;
}

export interface MaterialRequirementDto {
  materialId: string;
  lineNo: number;
  itemCode: string;
  itemName: string;
  uomCode: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
  theoreticalQty: string;
  adjustedQty: string;
  lots: RequirementLotDto[];
  shortQty: string;
  lotsWithoutAssay: string[];
}

export interface ProductionRequirementDto {
  orderId: string;
  batchNo: string;
  /** PLAN: a preview over today's free APPROVED stock (FEFO); nothing is held until the batch is released. */
  basis: 'PLAN';
  materials: MaterialRequirementDto[];
}
