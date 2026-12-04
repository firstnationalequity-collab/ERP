// Printed packaging reconciliation (/api/v1/prod/orders/:id/packaging; owner 2026-12-04, PRD-06; 0098).
// For each printed PM material line: issued = used + destroyed + returned, within prod.packaging.tolerance_pct of the
// issued quantity; outside it an OPEN deviation of the batch is named. Quantities travel as decimal strings (rule 10).
import { z } from 'zod';
import { ESignRequest } from '../core/esign';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');

/** Production counts what was used and destroyed of one printed item and signs (meaning PERFORMED). */
export const ReconcilePackagingRequest = z
  .object({
    itemId: id,
    usedQty: decimalString(14, 4, 'Used quantity'),
    destroyedQty: decimalString(14, 4, 'Destroyed quantity'),
    /** An OPEN deviation of the batch: required when the difference is outside the tolerance, refused otherwise. */
    deviationId: id.nullable().optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    signature: ESignRequest,
  })
  .strict();
export type ReconcilePackagingRequest = z.infer<typeof ReconcilePackagingRequest>;

export interface PackagingReconciliationDto {
  id: string;
  issuedQty: string;
  returnedQty: string;
  usedQty: string;
  destroyedQty: string;
  /** issued − used − destroyed − returned. */
  differenceQty: string;
  tolerancePct: string;
  withinTolerance: boolean;
  deviationId: string | null;
  deviationDocNo: string | null;
  notes: string | null;
  recordedBy: string;
  recordedByName: string | null;
  recordedAt: string;
}

/** One printed PM item of the batch: its current issues / returns and its newest reconciliation. */
export interface PackagingLineDto {
  itemId: string;
  itemCode: string;
  itemName: string;
  /** The item's base unit (issues are in it). */
  uomCode: string;
  issuedQty: string;
  returnedQty: string;
  /** The newest reconciliation of the item, if any. */
  latest: PackagingReconciliationDto | null;
  /** False when nothing was issued, or the newest reconciliation matches the current issues and returns. */
  needsReconciliation: boolean;
}

export interface BatchPackagingDto {
  /** prod.packaging.tolerance_pct in force. */
  tolerancePct: string;
  lines: PackagingLineDto[];
}
