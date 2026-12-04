// Fixed assets (/api/v1/fin/assets; owner 2026-12-04, FIN-06; 0091). Amounts are decimal strings (rule 10).
import { z } from 'zod';
import { DepreciationMethod, type DepreciationRunStatus, type FixedAssetStatus } from '../../enums';
import { decimalString } from '../master/masters';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const money = (label: string) => decimalString(16, 2, label);
const above0 = (s: z.ZodString, label: string) => s.refine((v) => /[1-9]/.test(v), `${label} must be above zero`);

export const AssetCategoryRequest = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,29}$/, 'Code: capitals, digits, - or _'),
    name: z.string().trim().min(1).max(120),
    method: z.enum(DepreciationMethod),
    /** Per year, e.g. 10 for 10 %. */
    ratePct: above0(decimalString(5, 4, 'Rate'), 'Rate').refine((v) => Number(v) <= 100, 'Rate: at most 100 %'),
    costAccountId: id,
    accumAccountId: id,
    expenseAccountId: id,
  })
  .strict();
export type AssetCategoryRequest = z.infer<typeof AssetCategoryRequest>;

export interface AssetCategoryDto {
  id: string;
  code: string;
  name: string;
  method: DepreciationMethod;
  ratePct: string;
  costAccountId: string;
  costAccountCode: string;
  accumAccountId: string;
  accumAccountCode: string;
  expenseAccountId: string;
  expenseAccountCode: string;
  isActive: boolean;
  isPlaceholder: boolean;
  /** Capitalised assets exist: method, rate and accounts are fixed. */
  inUse: boolean;
}

const assetFields = {
  name: z.string().trim().min(1).max(200),
  categoryId: id,
  location: optText(120),
  serialNo: optText(120),
  vendorId: id.nullable().optional(),
  acquisitionDate: isoDate,
  inServiceDate: isoDate,
  /** First month depreciated (any day of it; stored as the 1st). Default: the in-service month. */
  depreciationStart: isoDate.nullable().optional(),
  cost: above0(money('Cost'), 'Cost'),
  residualValue: money('Residual value').optional(),
  /** Accumulated depreciation brought in with an existing asset. */
  openingAccumulated: money('Opening accumulated depreciation').optional(),
  notes: optText(1000),
};
export const FixedAssetRequest = z.object(assetFields).strict();
export type FixedAssetRequest = z.infer<typeof FixedAssetRequest>;

export const CapitaliseAssetRequest = z.object({ capitalisationDate: isoDate }).strict();
export type CapitaliseAssetRequest = z.infer<typeof CapitaliseAssetRequest>;

export const DisposeAssetRequest = z
  .object({ disposalDate: isoDate, proceeds: money('Proceeds'), signature: ESignRequest })
  .strict();
export type DisposeAssetRequest = z.infer<typeof DisposeAssetRequest>;

export const FixedAssetListQuery = z
  .object({
    status: z.string().optional(),
    categoryId: id.optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type FixedAssetListQuery = z.infer<typeof FixedAssetListQuery>;

export interface DepreciationLineDto {
  runId: string;
  month: string;
  amount: string;
  runStatus: DepreciationRunStatus;
}

export interface FixedAssetDto {
  id: string;
  docNo: string;
  name: string;
  categoryId: string;
  categoryCode: string;
  categoryName: string;
  method: DepreciationMethod;
  ratePct: string;
  location: string | null;
  serialNo: string | null;
  vendorId: string | null;
  vendorName: string | null;
  acquisitionDate: string;
  inServiceDate: string;
  depreciationStart: string;
  cost: string;
  residualValue: string;
  openingAccumulated: string;
  /** Opening + POSTED runs. */
  accumulated: string;
  netBookValue: string;
  /** Last month depreciated (first day), null if none. */
  depreciatedTo: string | null;
  notes: string | null;
  status: FixedAssetStatus;
  capitalisationDate: string | null;
  acquisitionJournalId: string | null;
  acquisitionJournalDocNo: string | null;
  disposalDate: string | null;
  disposalProceeds: string | null;
  accumulatedAtDisposal: string | null;
  disposalGain: string | null;
  disposalReason: string | null;
  disposalJournalId: string | null;
  disposalJournalDocNo: string | null;
  disposedByName: string | null;
  createdByName: string;
  depreciation: DepreciationLineDto[];
}

export const DepreciationRunRequest = z.object({ periodId: id }).strict();
export type DepreciationRunRequest = z.infer<typeof DepreciationRunRequest>;

export const ReverseDepreciationRunRequest = z.object({ signature: ESignRequest }).strict();
export type ReverseDepreciationRunRequest = z.infer<typeof ReverseDepreciationRunRequest>;

export const DepreciationRunListQuery = z
  .object({
    status: z.string().optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type DepreciationRunListQuery = z.infer<typeof DepreciationRunListQuery>;

export interface DepreciationRunDto {
  id: string;
  periodId: string;
  periodName: string;
  periodMonth: string;
  runDate: string;
  total: string;
  journalId: string | null;
  journalDocNo: string | null;
  status: DepreciationRunStatus;
  createdByName: string;
  createdAt: string;
  reversedByName: string | null;
  reversalDate: string | null;
  reversalReason: string | null;
  /** Per category: the amount posted. */
  categories: { categoryId: string; code: string; name: string; amount: string }[];
  assetCount: number;
}
