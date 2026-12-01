import { z } from 'zod';
import type { BatchStatus, LotStatus } from '../../enums';
import { ESignRequest } from '../core/esign';

export const QaDecisionRequest = z.object({ signature: ESignRequest }).strict();
export type QaDecisionRequest = z.infer<typeof QaDecisionRequest>;

export const BatchReleaseCheckLabels = {
  batchClosed: 'Batch closed',
  lotReady: 'FG lot ready for decision',
  notExpired: 'FG lot within expiry',
  deviationsClosed: 'All deviations closed',
  currentBmr: 'Current BMR generated',
  allResults: 'Valid result for every pinned test',
  allReviewed: 'All latest results reviewed',
  allPassing: 'All latest results passing',
  noOpenOos: 'No unresolved OOS investigations',
  independent: 'Independent QA releaser',
} as const;
export type BatchReleaseChecks = Record<keyof typeof BatchReleaseCheckLabels, boolean>;

export interface BatchReleaseDto {
  orderId: string;
  batchNo: string;
  status: BatchStatus;
  lotId: string | null;
  lotNo: string | null;
  lotStatus: LotStatus | null;
  checks: BatchReleaseChecks;
}
