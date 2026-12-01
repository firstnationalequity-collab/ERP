// Batch stages, line clearance and resource hours (/api/v1/prod/orders/:id/stages; M6 task 4; 0056).
// Hours travel as decimal strings (rule 10 style: NUMERIC(18,4), never JS floats).
import { z } from 'zod';
import type { BatchStageStatus, LineClearanceStatus } from '../../enums';
import { ESignRequest } from '../core/esign';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const hours = (label: string) => decimalString(14, 4, label);

/** Production clears the line before a stage and signs (meaning PERFORMED). */
export const RecordLineClearanceRequest = z
  .object({
    productionLineId: id,
    /** What was checked (previous product, documents, labels removed, cleaned). */
    notes: z.string().trim().max(1000).nullable().optional(),
    signature: ESignRequest,
  })
  .strict();
export type RecordLineClearanceRequest = z.infer<typeof RecordLineClearanceRequest>;

/** IPQA checks the clearance (meaning REVIEWED): verified, or rejected with the signature's reason. */
export const CheckLineClearanceRequest = z.object({ signature: ESignRequest }).strict();
export type CheckLineClearanceRequest = z.infer<typeof CheckLineClearanceRequest>;

/** The stage is signed (meaning PERFORMED) with the line it ran on, its hours and the IPC notes. */
export const SignStageRequest = z
  .object({
    productionLineId: id,
    machineHours: hours('Machine hours'),
    labourHours: hours('Labour hours'),
    ipcNotes: z.string().trim().max(4000).nullable().optional(),
    signature: ESignRequest,
  })
  .strict();
export type SignStageRequest = z.infer<typeof SignStageRequest>;

export interface LineClearanceDto {
  id: string;
  status: LineClearanceStatus;
  productionLineId: string;
  productionLineCode: string;
  notes: string | null;
  clearedBy: string;
  clearedByName: string | null;
  clearedAt: string;
  checkedBy: string | null;
  checkedByName: string | null;
  checkedAt: string | null;
  rejectReason: string | null;
}

export interface BatchStageDto {
  id: string;
  stageNo: number;
  name: string;
  instructions: string | null;
  lineClearanceRequired: boolean;
  ipcRequired: boolean;
  status: BatchStageStatus;
  productionLineId: string | null;
  productionLineCode: string | null;
  machineHours: string | null;
  labourHours: string | null;
  ipcNotes: string | null;
  signedBy: string | null;
  signedByName: string | null;
  signedAt: string | null;
  /** Newest first. */
  clearances: LineClearanceDto[];
}

/** Resource hours of a batch per production line (signed stages). */
export interface ResourceHoursDto {
  productionLineId: string;
  productionLineCode: string;
  machineHours: string;
  labourHours: string;
}

export interface BatchStagesDto {
  stages: BatchStageDto[];
  /** Issues of the batch still waiting for the dispensing checker: stages cannot be signed while above zero. */
  unverifiedIssues: number;
  resourceHours: ResourceHoursDto[];
}
