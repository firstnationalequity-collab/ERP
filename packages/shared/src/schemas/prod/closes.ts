// Batch close (/api/v1/prod/orders/:id/close; M6 task 6; 0059; architecture §4 IN_PROCESS → AWAITING_QA, §6).
// The Production Supervisor submits (prod.batch.close: opens the BATCH_CLOSE approval); the Production Manager approves
// it in the approvals inbox with e-signature (prod.batch.approve_close), which costs the batch, posts the journals and
// moves it to AWAITING_QA. Amounts travel as decimal strings (rule 10).
import { z } from 'zod';

/** Submitting the close takes no data: it opens the approval. */
export const SubmitBatchCloseRequest = z.object({}).strict();
export type SubmitBatchCloseRequest = z.infer<typeof SubmitBatchCloseRequest>;

export interface BatchCloseResourceDto {
  batchStageId: string;
  stageNo: number;
  stageName: string;
  productionLineId: string;
  lineCode: string;
  machineHours: string;
  labourHours: string;
  /** The line's rate in force on the close date (null in a preview when the line has none). */
  costRateId: string | null;
  machineRate: string | null;
  labourRate: string | null;
  overheadPct: string | null;
  machineCost: string | null;
  labourCost: string | null;
  overheadCost: string | null;
}

export interface BatchCloseCostDto {
  isToll: boolean;
  /** Own lots issued, net of returns (on a toll batch: the ALBERT-supplied lines). */
  materialsCost: string;
  machineCost: string;
  labourCost: string;
  overheadCost: string;
  conversionCost: string;
  batchCost: string;
  /** Value booked on the FG lot at output (zero for a toll lot). */
  outputValue: string;
  /** Own batch: added to the FG lot (value-only row). */
  fgAdjustment: string;
  /** Own batch whose FG lot is empty: to production variance. */
  varianceValue: string;
  /** Toll batch: to cost of toll manufacturing. */
  tollCost: string;
  resources: BatchCloseResourceDto[];
}

export interface BatchCloseDto {
  orderId: string;
  batchNo: string;
  status: string;
  /** Why the batch cannot be submitted / closed now; empty = it can. */
  blockers: string[];
  /** The open or last BATCH_CLOSE approval of the batch. */
  approvalId: string | null;
  approvalStatus: string | null;
  /** The close as written (set once closed). */
  closed: (BatchCloseCostDto & { closeDate: string; closedBy: string; closedByName: string | null; closedAt: string; lotId: string }) | null;
  /** What the close would book today (null once closed, or when the output is not verified yet). */
  preview: BatchCloseCostDto | null;
}
