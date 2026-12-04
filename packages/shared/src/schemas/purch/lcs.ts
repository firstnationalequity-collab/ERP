// Letters of credit (/api/v1/purch/lcs; owner 2026-12-04, PRC-05; 0090). Amounts are decimal strings (rule 10).
import { z } from 'zod';
import { LcPostingKind, type LcPostingStatus, type LcStatus } from '../../enums';
import { decimalString } from '../master/masters';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const above0 = (s: z.ZodString, label: string) => s.refine((v) => /[1-9]/.test(v), `${label} must be above zero`);
const money = (label: string) => decimalString(16, 2, label);

const lcFields = {
  lcNo: z.string().trim().min(1).max(60),
  bankName: z.string().trim().min(1).max(120),
  vendorId: id,
  /** Optional import PO of the vendor, in the LC currency. */
  poId: id.nullable().optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code'),
  lcAmount: above0(money('LC amount'), 'LC amount'),
  issueDate: isoDate,
  expiryDate: isoDate,
  notes: optText(1000),
};
export const LcRequest = z.object(lcFields).strict();
export type LcRequest = z.infer<typeof LcRequest>;

/**
 * A posting from the bank advice, in PKR on the advice date. RETIREMENT: `amount` is what the bank paid in all,
 * `marginApplied` the part taken from the margin, `foreignAmount` the bill retired in the LC currency.
 */
export const LcPostingRequest = z
  .object({
    kind: z.enum(LcPostingKind),
    postingDate: isoDate,
    amount: above0(money('Amount'), 'Amount'),
    marginApplied: money('Margin applied').optional(),
    foreignAmount: above0(money('Foreign amount'), 'Foreign amount').optional(),
    reference: z.string().trim().min(1).max(60),
    notes: optText(1000),
  })
  .strict();
export type LcPostingRequest = z.infer<typeof LcPostingRequest>;

export const ReverseLcPostingRequest = z.object({ signature: ESignRequest }).strict();
export type ReverseLcPostingRequest = z.infer<typeof ReverseLcPostingRequest>;

export const LcListQuery = z
  .object({
    status: z.string().optional(),
    vendorId: id.optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type LcListQuery = z.infer<typeof LcListQuery>;

export interface LcPostingDto {
  id: string;
  kind: (typeof LcPostingKind)[number];
  postingDate: string;
  amount: string;
  marginApplied: string;
  foreignAmount: string | null;
  reference: string;
  notes: string | null;
  journalId: string;
  journalDocNo: string;
  status: LcPostingStatus;
  createdByName: string;
  reversedByName: string | null;
  reversalDate: string | null;
  reversalReason: string | null;
}

export interface LcDto {
  id: string;
  docNo: string;
  lcNo: string;
  bankName: string;
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  poId: string | null;
  poDocNo: string | null;
  currency: string;
  lcAmount: string;
  issueDate: string;
  expiryDate: string;
  notes: string | null;
  status: LcStatus;
  /** PKR: margin held by the bank; retirements; vendor payments through the LC; retired but not yet settled; bank charges. */
  marginBalance: string;
  retired: string;
  retiredForeign: string;
  settled: string;
  unsettled: string;
  bankCharges: string;
  createdByName: string;
  createdAt: string;
  postings: LcPostingDto[];
}
