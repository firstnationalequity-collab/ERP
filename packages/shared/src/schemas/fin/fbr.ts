import { z } from 'zod';
import { FbrStatus, type ArPdfStatus, type FbrConnector, type FbrMode } from '../../enums';

export const FbrListQuery = z.object({
  status: z.enum(FbrStatus).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
export type FbrListQuery = z.infer<typeof FbrListQuery>;

export interface FbrSubmissionDto {
  id: string;
  documentId: string;
  mode: Exclude<FbrMode, 'off'>;
  connector: FbrConnector;
  status: FbrStatus;
  attempts: number;
  fbrInvoiceNo: string | null;
  error: string | null;
  needsReconciliation: boolean;
  nextAttemptAt: string | null;
}
export interface FbrQueueRow extends FbrSubmissionDto {
  docNo: string;
  docDate: string;
  kind: 'SALES_INVOICE' | 'TOLL_INVOICE' | 'CREDIT_NOTE';
}
export interface ArPdfVersionDto {
  id: string;
  version: number;
  status: ArPdfStatus;
  fileName: string;
  fbrInvoiceNo: string | null;
}
