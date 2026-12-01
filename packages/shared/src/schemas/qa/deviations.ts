import { z } from 'zod';
import { DeviationCategory, type DeviationStatus } from '../../enums';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^\d+$/, 'Invalid id');
export const RaiseDeviationRequest = z.object({
  orderId: id,
  lotId: id.optional(),
  stageId: id.optional(),
  category: z.enum(DeviationCategory),
  description: z.string().trim().min(10).max(2000),
}).strict();
export type RaiseDeviationRequest = z.infer<typeof RaiseDeviationRequest>;

export const ReviewDeviationRequest = z.object({
  impactAssessment: z.string().trim().min(10).max(2000),
  capa: z.string().trim().min(3).max(2000),
}).strict();
export type ReviewDeviationRequest = z.infer<typeof ReviewDeviationRequest>;

export const CloseDeviationRequest = z.object({ signature: ESignRequest }).strict();
export type CloseDeviationRequest = z.infer<typeof CloseDeviationRequest>;

export interface DeviationDto {
  id: string;
  docNo: string;
  orderId: string;
  batchNo: string;
  lotId: string | null;
  stageId: string | null;
  category: DeviationCategory;
  description: string;
  impactAssessment: string | null;
  capa: string | null;
  conclusion: string | null;
  status: DeviationStatus;
  createdBy: string;
  createdAt: string;
  closedBy: string | null;
  closedAt: string | null;
}
