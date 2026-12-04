// Material issue by scan with a dispensing checker, and returns from the floor (/api/v1/prod/orders/:id/issues,
// /returns; M6 task 3; 0055). Quantities travel as decimal strings (rule 10).
import { z } from 'zod';
import type { MaterialIssueKind, MaterialIssueStatus } from '../../enums';
import { ESignRequest, WitnessSignRequest } from '../core/esign';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const qty = decimalString(14, 4, 'Quantity').refine((v) => /[1-9]/.test(v), 'Quantity must be above zero');

/** The Storekeeper scans a lot of the batch's lot plan, weighs and signs (meaning PERFORMED). */
export const IssueMaterialRequest = z
  .object({
    /** The scanned lot number (label barcode). */
    barcode: z.string().trim().min(1, 'Scan the lot label').max(60),
    qty,
    /** Where the lot is taken from; needed only when the lot is at more than one location. */
    locationId: id.optional(),
    signature: ESignRequest,
  })
  .strict();
export type IssueMaterialRequest = z.infer<typeof IssueMaterialRequest>;

/**
 * Extra issue (core enhancement 2; 0075): more of a material line than its lot plan holds. The Storekeeper scans the
 * lot, weighs and signs (PERFORMED); the Production Manager authorises at the same terminal (witness, APPROVED, with
 * the reason). APPROVED lot, expiry / retest at use and FEFO still apply; the dispensing checker verifies it later.
 */
export const ExtraIssueRequest = z
  .object({
    /** The batch's material line (production order material id). */
    materialId: id,
    barcode: z.string().trim().min(1, 'Scan the lot label').max(60),
    qty,
    locationId: id.optional(),
    reason: z.string().trim().min(3, 'Give the reason for the extra issue (at least 3 characters)').max(500),
    /**
     * Owner 2026-12-03: an OPEN deviation of the batch; required once the line's extra issues (this one included) exceed
     * prod.extra_issue.deviation_pct of its planned quantity (DEVIATION_REQUIRED); may be named below it.
     */
    deviationId: id.optional(),
    signature: ESignRequest,
    authorization: WitnessSignRequest,
  })
  .strict();
export type ExtraIssueRequest = z.infer<typeof ExtraIssueRequest>;

export const ExtraIssueReportQuery = z
  .object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD').optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD').optional(),
    orderId: id.optional(),
  })
  .strict();
export type ExtraIssueReportQuery = z.infer<typeof ExtraIssueReportQuery>;

/** One extra issuance, for the "Extra issuances" report, the BMR and the batch cost. */
export interface ExtraIssueReportRow {
  issueId: string;
  orderId: string;
  batchNo: string;
  productName: string;
  materialLineNo: number;
  itemCode: string;
  itemName: string;
  lotNo: string;
  qty: string;
  uomCode: string;
  /** Value issued to WIP (2 decimals; 0 for customer-supplied material); null without fin.costing.view. */
  value: string | null;
  reason: string;
  /** Business date of the issue movement (YYYY-MM-DD). */
  issuedOn: string;
  issuedAt: string;
  issuedByName: string | null;
  authorizedByName: string | null;
  verifiedByName: string | null;
  /** 0077: the deviation the extra issue names (required above prod.extra_issue.deviation_pct). */
  deviationDocNo: string | null;
  status: MaterialIssueStatus;
}

/** An OPEN deviation of a batch, offered when an extra issue needs one (0077). */
export interface BatchOpenDeviationDto {
  id: string;
  docNo: string;
  category: string;
  description: string;
}

/** A second person checks the weighing and signs (meaning REVIEWED). */
export const VerifyIssueRequest = z.object({ signature: ESignRequest }).strict();
export type VerifyIssueRequest = z.infer<typeof VerifyIssueRequest>;

/** Unused material of an issued lot goes back to a store location. */
export const ReturnMaterialRequest = z
  .object({
    barcode: z.string().trim().min(1, 'Scan the lot label').max(60),
    qty,
    locationId: id,
    reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500),
  })
  .strict();
export type ReturnMaterialRequest = z.infer<typeof ReturnMaterialRequest>;

export interface MaterialIssueDto {
  id: string;
  movementId: string;
  kind: MaterialIssueKind;
  status: MaterialIssueStatus;
  materialLineNo: number;
  itemCode: string;
  itemName: string;
  lotId: string;
  lotNo: string;
  qty: string;
  uomCode: string;
  locationId: string;
  reason: string | null;
  /** An extra issue (0075): beyond the lot plan, authorised by the Production Manager. */
  extra: boolean;
  authorizedByName: string | null;
  doneBy: string;
  doneByName: string | null;
  doneAt: string;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
}
