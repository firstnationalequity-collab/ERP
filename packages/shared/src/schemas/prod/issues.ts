// Material issue by scan with a dispensing checker, and returns from the floor (/api/v1/prod/orders/:id/issues,
// /returns; M6 task 3; 0055). Quantities travel as decimal strings (rule 10).
import { z } from 'zod';
import type { MaterialIssueKind, MaterialIssueStatus } from '../../enums';
import { ESignRequest } from '../core/esign';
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
  doneBy: string;
  doneByName: string | null;
  doneAt: string;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
}
