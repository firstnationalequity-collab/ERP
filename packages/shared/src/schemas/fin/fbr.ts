import { z } from 'zod';
import { ESignRequest } from '../core/esign';
import { FbrStatus, type ArPdfStatus, type FbrConnector, type FbrMode } from '../../enums';

export const FbrListQuery = z.object({
  status: z.enum(FbrStatus).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
export type FbrListQuery = z.infer<typeof FbrListQuery>;

/**
 * Review of PR #7 (0072): a submission whose outcome PRAL never confirmed (needsReconciliation) is resolved by the
 * Finance Manager after checking PRAL, with an e-signature (REVIEWED) and reason: ACCEPTED = PRAL holds the document
 * (its FBR invoice number is recorded, nothing is sent again); NOT_RECEIVED = PRAL has no record (sent again once).
 */
export const ReconcileFbrRequest = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('ACCEPTED'), fbrInvoiceNo: z.string().trim().regex(/^[A-Za-z0-9-]{1,100}$/, 'FBR invoice number: letters, digits and dashes'), signature: ESignRequest }).strict(),
  z.object({ outcome: z.literal('NOT_RECEIVED'), signature: ESignRequest }).strict(),
]);
export type ReconcileFbrRequest = z.infer<typeof ReconcileFbrRequest>;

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
