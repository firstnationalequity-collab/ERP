// Lot date correction API (/api/v1/qc/lots/:id/date-corrections). M5 task 1, owner confirmed 2026-11-30; rules mirror
// apps/api/src/db/migrations/0043_lot_date_corrections.sql. Fixing a wrong entry is not an extension: only while the
// lot is QUARANTINE / UNDER_TEST, by the QC Manager (qc.lot.correct_dates), with an APPROVED e-signature, a reason and
// the supplier's CoA attached to the lot's current sample request. Material lots only (FG dates come from the batch).
import { z } from 'zod';
import type { LotStatus } from '../../enums';
import { ESignRequest } from '../core/esign';
import type { AttachmentDto } from '../core/attachments';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const idString = z.string().regex(/^\d+$/, 'Invalid id');

/**
 * The lot's dates after the correction (all three, null = no date). At least one differs from the lot's dates.
 * The e-signature meaning is APPROVED; its reason is the correction's reason (what was entered wrongly and why).
 */
export const CorrectLotDatesRequest = z
  .object({
    mfgDate: isoDate.nullable(),
    expiryDate: isoDate.nullable(),
    retestDate: isoDate.nullable(),
    coaAttachmentId: idString,
    signature: ESignRequest,
  })
  .strict()
  .refine((v) => v.expiryDate === null || v.mfgDate === null || v.expiryDate > v.mfgDate, {
    message: 'The expiry date is after the manufacturing date',
    path: ['expiryDate'],
  })
  .refine((v) => v.retestDate === null || v.expiryDate === null || v.retestDate <= v.expiryDate, {
    message: 'The retest date is on or before the expiry date',
    path: ['retestDate'],
  })
  .refine((v) => v.retestDate === null || v.mfgDate === null || v.retestDate > v.mfgDate, {
    message: 'The retest date is after the manufacturing date',
    path: ['retestDate'],
  });
export type CorrectLotDatesRequest = z.infer<typeof CorrectLotDatesRequest>;

export interface LotDateCorrectionDto {
  id: string;
  lotStatus: LotStatus;
  oldMfgDate: string | null;
  newMfgDate: string | null;
  oldExpiryDate: string | null;
  newExpiryDate: string | null;
  oldRetestDate: string | null;
  newRetestDate: string | null;
  reason: string;
  coaAttachmentId: string;
  correctedBy: string;
  correctedByName: string;
  correctedAt: string;
}

export interface LotDatesDto {
  lotId: string;
  lotNo: string;
  lotStatus: LotStatus;
  itemCode: string;
  itemName: string;
  itemType: string;
  mfgDate: string | null;
  expiryDate: string | null;
  retestDate: string | null;
  /** The lot's current (OPEN / SAMPLED) sample request: the CoA is attached to it. */
  sampleRequestId: string | null;
  /** Files on that request that are not voided (candidates for the CoA). */
  coaFiles: AttachmentDto[];
  /** May the signed-in user correct the dates now, and why not. */
  canCorrect: boolean;
  blockers: string[];
  corrections: LotDateCorrectionDto[];
}
