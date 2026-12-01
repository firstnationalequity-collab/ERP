// Production orders (batches) and their material requirement (/api/v1/prod/orders). M6 task 1; 0052.
// The batch takes the product's APPROVED master formula; quantities are computed (potency-adjusted for API lines,
// filler compensated), never typed. Status changes are action endpoints (release, cancel: task 2).
// Quantities travel as decimal strings, never JS numbers (rule 10).
import { z } from 'zod';
import type { AssayBasis, BatchStatus, LotStatus, MaterialSupplier } from '../../enums';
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

export const ProductionOrderCancelRequest = z.object({ reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500) }).strict();
export type ProductionOrderCancelRequest = z.infer<typeof ProductionOrderCancelRequest>;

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
  /** Set at release: the quantity to dispense (sum of the line's lot plan). */
  adjustedQty: string | null;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
  /** Toll products: CUSTOMER (the customer's lots) or ALBERT (Albert's lots, charged to the customer in M8). */
  suppliedBy: MaterialSupplier | null;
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
  releasedByName: string | null;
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
  suppliedBy: MaterialSupplier | null;
  theoreticalQty: string;
  adjustedQty: string;
  lots: RequirementLotDto[];
  shortQty: string;
  lotsWithoutAssay: string[];
}

export interface ProductionRequirementDto {
  orderId: string;
  batchNo: string;
  /** PLAN: a preview over today's free APPROVED stock (FEFO); nothing is held. RESERVED: the lot plan made at release. */
  basis: 'PLAN' | 'RESERVED';
  materials: MaterialRequirementDto[];
}

/** Stock the batch could use but may not: lots that are not APPROVED (quarantine, under test, hold, ...). */
export interface UnusableLotDto {
  lotNo: string;
  status: LotStatus;
  qty: string;
}

export interface ReleaseCheckMaterialDto extends MaterialRequirementDto {
  unusableLots: UnusableLotDto[];
}

export interface ReleaseProblemDto {
  code: 'FORMULA_NOT_APPROVED' | 'ROUTING_REQUIRED' | 'YIELD_RANGE_REQUIRED' | 'MATERIAL_NOT_AVAILABLE' | 'TOLL_MATERIAL_SHORT' | 'TOLL_SUPPLIER_REQUIRED';
  message: string;
  lineNo: number | null;
}

/** GET /prod/orders/:id/release-check: what stops the release today (empty problems = it can be released). */
export interface ReleaseCheckDto {
  orderId: string;
  batchNo: string;
  canRelease: boolean;
  problems: ReleaseProblemDto[];
  materials: ReleaseCheckMaterialDto[];
}
