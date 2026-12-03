// Journals API (/api/v1/fin/journals), read-only (M2 task 7). Journals are written only by engines/posting
// (system journals, series SJ); manual journal vouchers (series JV) come with M8.
import { ESignRequest } from '../core/esign';
import { z } from 'zod';
import { PostingEvent, PostingStatus } from '../../enums';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');

export const JournalListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
  /** Document number or narration. */
  search: z.string().trim().max(100).optional(),
  status: z.enum(PostingStatus).optional(),
  event: z.enum(PostingEvent).optional(),
  /** MANUAL = journal vouchers, SYSTEM = posted by modules. */
  kind: z.enum(['MANUAL', 'SYSTEM']).optional(),
  sourceType: z.string().trim().regex(/^[A-Z][A-Z_]{1,29}$/).optional(),
  sourceId: z.string().regex(/^\d+$/).optional(),
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
});
export type JournalListQuery = z.infer<typeof JournalListQuery>;

export const JournalImpactQuery = z.object({
  sourceType: z.string().regex(/^[A-Z][A-Z_]{1,29}$/),
  sourceId: z.string().regex(/^[1-9]\d{0,17}$/),
  movementId: z.string().regex(/^[1-9]\d{0,17}$/).optional(),
  events: z.string().max(250).transform((value) => value.split(',')).pipe(z.array(z.enum(PostingEvent)).min(1).max(10)).optional(),
  page: z.coerce.number().int().positive().max(100_000).default(1),
}).strict();
export type JournalImpactQuery = z.infer<typeof JournalImpactQuery>;

export interface JournalLineDto {
  id: string;
  lineNo: number;
  accountId: string;
  accountCode: string;
  accountName: string;
  debit: string;
  credit: string;
  costCenterId: string | null;
  customerId: string | null;
  vendorId: string | null;
  productionOrderId: string | null;
  taxCodeId: string | null;
  narration: string | null;
}

export interface JournalEntryDto {
  id: string;
  docNo: string;
  entryDate: string;
  periodId: string;
  sourceType: string;
  sourceId: string | null;
  event: PostingEvent | null;
  narration: string;
  status: PostingStatus;
  /** Sum of the debit lines (= sum of the credits once posted). */
  total: string;
  postedAt: string | null;
  postedBy: string | null;
  reversalOf: string | null;
  reversalId: string | null;
  reversedAt: string | null;
  reversedBy: string | null;
  createdAt: string;
  createdBy: string;
}

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const money = z.string().regex(/^\d{1,16}(\.\d{1,2})?$/);
export const CreateManualJournal = z.object({
  date: isoDate,
  narration: z.string().trim().min(3).max(500),
  lines: z.array(z.object({
    accountId: id, debit: money, credit: money,
    costCenterId: id.optional(), customerId: id.optional(), vendorId: id.optional(),
    narration: z.string().trim().max(500).optional(),
  }).strict().refine((line) => !line.customerId || !line.vendorId, 'Choose a customer or a vendor per line')).min(2).max(250),
}).strict();
export type CreateManualJournal = z.infer<typeof CreateManualJournal>;
export const ReverseManualJournal = z.object({ date: isoDate, signature: ESignRequest }).strict();
export type ReverseManualJournal = z.infer<typeof ReverseManualJournal>;

/** Owner 03-12-2026 (0071): cancel a DRAFT voucher (creator or Finance Manager) with a reason; it never posts. */
export const CancelManualJournal = z.object({ reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500) }).strict();
export type CancelManualJournal = z.infer<typeof CancelManualJournal>;

export interface JournalEntryDetailDto extends JournalEntryDto {
  approvalId?: string;
  approvalStatus?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  lines: JournalLineDto[];
}
