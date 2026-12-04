// Sales: quotations with a cost sheet, discount approval and versions (/api/v1/sales/quotations). M5 task 3; 0047.
// Status changes are action endpoints (submit, send, accept, lost, revise); PATCH replaces a DRAFT only.
// Money, quantities and rates travel as decimal strings, never JS numbers (rule 10).
import { z } from 'zod';
import { CostSource, type QuotationStatus } from '../../enums';
import { decimalString, unitRate, type MrpWarning } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const reason = z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500);
const qty = decimalString(14, 4, 'Quantity').refine((v) => /[1-9]/.test(v), 'Quantity must be above zero');
/** A cost-sheet amount per 1,000 of the line's unit: money NUMERIC(18,2), zero or more. */
const per1000 = (label: string) => decimalString(16, 2, label);
const unitPrice = unitRate('Unit price').refine((v) => /[1-9]/.test(v), 'Unit price must be above zero');
/** Toll (contract) products are quoted per 1,000 units (owner 03-12, 0070); at most 3 decimals so ÷ 1000 is exact. */
const pricePer1000 = decimalString(12, 3, 'Price per 1,000').refine((v) => /[1-9]/.test(v), 'Price per 1,000 must be above zero');
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code');

/**
 * Cost sheet per 1,000 of the line's unit (in the quotation currency). RM and PM name their source (0048):
 * FORMULA_COST = the server's formula cost on the day it is saved or submitted (the amount sent is replaced by it);
 * MANUAL = the amount sent (Sales' override). The computed formula cost is stored next to it either way.
 */
export const CostSheet = z
  .object({
    rmCost: per1000('RM cost'),
    pmCost: per1000('PM cost'),
    conversionCost: per1000('Conversion cost'),
    overheadCost: per1000('Overhead'),
    margin: per1000('Margin'),
    rmSource: z.enum(CostSource).default('MANUAL'),
    pmSource: z.enum(CostSource).default('MANUAL'),
  })
  .strict();
export type CostSheet = z.infer<typeof CostSheet>;

/** Formula cost of one product unit (GET /sales/formula-cost). */
export const FormulaCostQuery = z
  .object({ itemId: id, uomId: id, currency: currency.default('PKR') })
  .strict();
export type FormulaCostQuery = z.infer<typeof FormulaCostQuery>;

export type CostBucket = 'RM' | 'PM';
/** Why a formula cost (or one material of it) could not be computed. */
export type CostGapCode = 'NO_APPROVED_FORMULA' | 'CURRENCY_NOT_PKR' | 'UNIT_NOT_CONVERTIBLE' | 'NO_RECEIPT_COST' | 'NO_MATERIALS';
export interface CostGap {
  code: CostGapCode;
  bucket?: CostBucket;
  itemId?: string;
  itemCode?: string;
}
export interface FormulaCostMaterialDto {
  itemId: string;
  itemCode: string;
  itemName: string;
  bucket: CostBucket;
  /** Base units of the material per 1,000 of the line's unit (6 dp, for display). */
  qtyPer1000: string | null;
  baseUomCode: string;
  /**
   * Latest received lot: its actual unit cost per base unit (receipt price + landed cost; owner 30-11-2026), the
   * receipt price, the receipt date and the lot; null when never received.
   */
  unitCost: string | null;
  receiptUnitCost: string | null;
  receiptDate: string | null;
  lotNo: string | null;
  /** Cost per 1,000 of the line's unit (2 dp); null when it cannot be computed. */
  cost: string | null;
}
/** RM / PM per 1,000 of the line's unit from the APPROVED formula × latest lot costs; null = blank (see gaps). */
export interface FormulaCostDto {
  formulaId: string | null;
  formulaVersion: number | null;
  rmCost: string | null;
  pmCost: string | null;
  gaps: CostGap[];
  materials: FormulaCostMaterialDto[];
}

const line = z
  .object({ itemId: id, uomId: id, qty, unitPrice: unitPrice.optional(), pricePer1000: pricePer1000.optional(), costSheet: CostSheet, notes: optText(500) })
  .strict()
  .refine((l) => (l.unitPrice === undefined) !== (l.pricePer1000 === undefined), {
    path: ['unitPrice'],
    message: 'Give the unit price (own products) or the price per 1,000 (toll products)',
  })
  .refine((l) => ['rmCost', 'pmCost', 'conversionCost', 'overheadCost'].some((k) => /[1-9]/.test(l.costSheet[k as keyof CostSheet])), {
    path: ['costSheet'],
    message: 'Fill in the cost sheet (RM, PM, conversion or overhead)',
  });

const fields = {
  customerId: id,
  validUntil: isoDate,
  currency: currency.default('PKR'),
  notes: optText(1000),
  lines: z.array(line).min(1, 'Add at least one line').max(999),
};

export const CreateQuotationRequest = z.object({ ...fields, enquiryId: id.optional() }).strict();
export type CreateQuotationRequest = z.infer<typeof CreateQuotationRequest>;

/** Replaces the whole DRAFT (header and lines). A new version keeps its customer and currency. */
export const UpdateQuotationRequest = z.object(fields).strict();
export type UpdateQuotationRequest = z.infer<typeof UpdateQuotationRequest>;

/** LOST and revise need a reason. */
export const QuotationReasonRequest = z.object({ reason }).strict();
export type QuotationReasonRequest = z.infer<typeof QuotationReasonRequest>;

export const QuotationListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
  status: z.string().trim().max(30).optional(),
  customerId: id.optional(),
  /** true: only the latest version of each quotation. */
  latestOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
export type QuotationListQuery = z.infer<typeof QuotationListQuery>;

// ---------------------------------------------------------------- responses

export interface QuotationLineDto {
  id: string;
  lineNo: number;
  itemId: string;
  itemCode: string;
  itemName: string;
  uomId: string;
  uomCode: string;
  qty: string;
  costSheet: CostSheet;
  /** RM + PM + conversion + overhead, per 1,000. */
  costPer1000: string;
  /** Cost + margin per 1,000. */
  sheetPer1000: string;
  /** Sheet price per unit (sheetPer1000 / 1000, 6 dp). */
  sheetPrice: string;
  /** The approved price list price on the quotation date (customer list first, then general), if any. */
  listPrice: string | null;
  priceListId: string | null;
  priceListCode: string | null;
  /** What the discount is measured against: the list price, else the sheet price. */
  referencePrice: string;
  unitPrice: string;
  /** Toll products: the quoted price per 1,000 units (unitPrice = this ÷ 1000); null for own products. */
  pricePer1000: string | null;
  /** (reference − quoted) / reference × 100, never below 0. */
  discountPercent: string;
  lineAmount: string;
  /** The quoted price is below cost (cost per 1,000 / 1000): adds the Finance Manager step (0048). */
  belowCost: boolean;
  /** The formula cost computed when the line was last saved or submitted (null = blank, see costGaps). */
  rmFormulaCost: string | null;
  pmFormulaCost: string | null;
  formulaId: string | null;
  costGaps: CostGap[];
  /** MRP ceiling in this unit over the quotation's days (PKR only). */
  mrp: string | null;
  mrpWarning: MrpWarning | null;
  notes: string | null;
}

export interface QuotationDto {
  id: string;
  docNo: string;
  version: number;
  /** The version this one replaces, and the one that replaced it. */
  supersedesId: string | null;
  supersededById: string | null;
  revisionReason: string | null;
  customerId: string;
  customerCode: string;
  customerName: string;
  quotationDate: string;
  validUntil: string;
  currency: string;
  notes: string | null;
  totalAmount: string;
  /** The largest line discount: chooses the approval band (QUOTATION_DISCOUNT). */
  maxDiscountPercent: string;
  /** A line is priced below its cost sheet: the approval adds the QUOTATION_BELOW_COST step (Finance Manager). */
  belowCost: boolean;
  status: QuotationStatus;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  submittedBy: string | null;
  submittedAt: string | null;
  approvalId: string | null;
  lines: QuotationLineDto[];
}
