import { z } from 'zod';
import type { BatchRecordStatus } from '../../enums';

export const GenerateBmrRequest = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
}).strict();
export type GenerateBmrRequest = z.infer<typeof GenerateBmrRequest>;

export interface BatchRecordDto {
  id: string;
  version: number;
  status: BatchRecordStatus;
  reason: string | null;
  fileName: string;
  sha256: string;
  createdAt: string;
  createdBy: string;
  createdByName: string;
}

export interface BatchRecordsDto {
  outputVerified: boolean;
  qaDecided: boolean;
  items: BatchRecordDto[];
}
