// Error codes returned by the API in { error: { code, message, details } }.
// Add new codes here so the web app can show the right message.
export const ErrorCodes = [
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'ACCOUNT_LOCKED',
  'ACCOUNT_INACTIVE',
  'PASSWORD_EXPIRED',
  'PASSWORD_CHANGE_REQUIRED',
  'PASSWORD_POLICY',
  'PASSWORD_REUSED',
  'SESSION_REVOKED',
  'FORBIDDEN',
  'SEGREGATION_OF_DUTIES',
  'SELF_ROLE_CHANGE',
  'ROLE_ADMIN_CONFLICT',
  'COUNTERSIGN_REQUIRED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'LAST_ADMIN',
  'QA_MANAGER_EXISTS',
  'INVALID_TRANSITION',
  'RECORD_LOCKED',
  'IN_USE',
  'ESIGN_FAILED',
  'PERIOD_CLOSED',
  'PERIOD_NOT_DEFINED',
  /** Periods close in order (earliest OPEN first) and reopen in order (latest CLOSED first) (owner Q2/Q3, 0022). */
  'PERIOD_OUT_OF_ORDER',
  'JOURNAL_UNBALANCED',
  'CONTROL_ACCOUNT',
  'TAX_RATE_NOT_CONFIRMED',
  'NUMBER_SERIES_MISSING',
  'APPROVAL_RULE_MISSING',
  'POSTING_RULE_MISSING',
  'INVENTORY_ACCOUNT_NOT_MAPPED',
  'INVENTORY_ACCOUNT_REMAPPED',
  'INVENTORY_ACCOUNT_CHANGED',
  'PLAN_NOT_EXHAUSTED',
  'DEVIATION_REQUIRED',
  'DEVIATION_NOT_OPEN',
  'APPROVER_ROLE_NOT_ALLOWED',
  'APPROVAL_CHAIN_FIXED',
  'FILE_TOO_LARGE',
  'FILE_TYPE_NOT_ALLOWED',
  'FILE_INTEGRITY_FAILED',
  'LOT_NOT_APPROVED',
  'LOT_NOT_RELEASED',
  /** Expiry checked at use (owner 2026-11-27; 0035): the lot's expiry date is reached (issue, reserve, dispatch). */
  'LOT_EXPIRED',
  /** The lot's retest date is reached: not issued or reserved until QC re-tests it (owner 2026-11-27; 0035). */
  'LOT_RETEST_DUE',
  'INSUFFICIENT_STOCK',
  'BATCH_NOT_CLOSED',
  'OPEN_DEVIATIONS',
  'BMR_REQUIRED',
  'LOT_EMPTY',
  'LOT_VALUE_NEGATIVE',
  'RETURN_EXCEEDS_DISPATCH',
  'DELIVERY_EXCEEDS_OPEN',
  'AR_ALLOCATION_EXCEEDS_OPEN',
  'CUSTOMER_NOT_ACTIVE',
  /** A lot disposal (DESTROY / RETURN_TO_VENDOR, → DESTROYED / RETURNED) without a valid QA witness signature (0020). */
  'WITNESS_REQUIRED',
  /** The witness signed for a different lot, movement type or quantity (0020). */
  'WITNESS_MISMATCH',
  /** A lot emptied by a disposal was not closed (DESTROYED / RETURNED) in the same transaction (0020). */
  'LOT_NOT_CLOSED',
  'VENDOR_NOT_APPROVED',
  /** A GMP material (AvlItemTypes) without an APPROVED approved source for the vendor (+ manufacturer at GRN) (0023). */
  'AVL_NOT_APPROVED',
  'VENDOR_NOT_ACTIVE',
  /** No Finance exchange rate for the currency on the document date (owner 2026-11-25, Q4). */
  'RATE_MISSING',
  /** A GRN would receive more than the PO line's open quantity plus the over-receipt tolerance (§7.5; 0027). */
  'OVER_RECEIPT',
  /** Remaining shelf life on the GRN date below setting purch.grn.min_shelf_life_pct (owner 2026-11-25; 0028). */
  'SHELF_LIFE_TOO_SHORT',
  /** A GRN reversal refused: a lot was sampled, moved, reserved or changed status (owner 2026-11-25; 0028). */
  'GRN_LOTS_IN_USE',
  /** Landed-cost corrections would take a charge below zero (owner 2026-11-25, 4b; 0030). GRN_HAS_LANDED_COST (0029) is gone: a GRN with posted charges is reversed with them. */
  'CORRECTION_EXCEEDS_CHARGE',
  /** A currency the document does not allow: PKR-only charge types and GD amounts (owner 2026-11-26; 0031). */
  'CURRENCY_NOT_ALLOWED',
  /** An invoice line or payment allocation beyond what is still open on the charge or invoice (0031). */
  'AMOUNT_EXCEEDS_OPEN',
  /** A warning the actor must acknowledge first, e.g. a vendor's filer status checked too long ago (owner 2026-11-26; 0032). */
  'ACKNOWLEDGEMENT_REQUIRED',
  /** A period does not close while documents dated in it are unposted (owner 2026-12-03; 0069). */
  'PERIOD_HAS_UNPOSTED',
  /** A return debit note is not reversed: its lot is no longer REJECTED (the return emptied it: RETURNED; or destroyed) (owner 2026-11-27; 0033). */
  'LOT_RETURN_NOT_REVERSIBLE',
  'CREDIT_LIMIT_EXCEEDED',
  /** The item has no APPROVED QC specification (M4; 0034). */
  'SPEC_NOT_APPROVED',
  /** Disposition (M4 task 3; 0037): a test of the specification has no result yet. */
  'QC_RESULTS_INCOMPLETE',
  /** Disposition: some results of the sample are not reviewed yet. */
  'QC_RESULTS_NOT_REVIEWED',
  /** Approval refused: the latest result of a test failed. */
  'QC_TEST_FAILED',
  /** A rejection no failed latest result supports needs a reason category and a description (owner 2026-11-27; 0038). */
  'QC_REJECT_CATEGORY_REQUIRED',
  /** QC does not approve or reject a finished-goods lot; QA decides (build-plan M4). */
  'FG_LOT_QA_DECIDES',
  /** QA does not reject a material lot; the QC Manager does (0042). */
  'MATERIAL_LOT_QC_DECIDES',
  /** Reason category EXPIRED for a lot whose expiry date is not reached (owner 2026-11-30; 0042). */
  'LOT_NOT_EXPIRED',
  /** A lot's expiry date is never changed or extended (owner 2026-11-30; 0042). */
  'EXPIRY_LOCKED',
  /** A lot date correction cites the supplier's CoA attached (not voided) to the lot's sample request (0043). */
  'COA_REQUIRED',
  /** OOS (owner 2026-11-27; 0040): an OOS investigation of the lot is open: no QC approval (rejection allowed). */
  'OOS_OPEN',
  /** A failed result is re-tested only after review opened its OOS investigation and it was closed INVALIDATED. */
  'OOS_REQUIRED',
  'OOS_NOT_INVALIDATED',
  /** Approval refused: the latest result of a test was invalidated by its OOS investigation and not re-tested yet. */
  'QC_RETEST_REQUIRED',
  /** Price lists (M5 task 2; 0044): a day that has passed keeps its prices; the list in force is fixed (409). */
  'PRICE_LIST_IN_FORCE',
  /** Another active list for the same customer (or general) and currency covers one of these days (409). */
  'PRICE_LIST_OVERLAP',
  /** A price list cannot start before today (422). */
  'PRICE_LIST_BACKDATED',
  /** No active price for this customer / item / unit / currency on that day (404). */
  'PRICE_NOT_FOUND',
  /** Price list submitted or approved (0045): approved = locked; new prices go on a new list (409). */
  'PRICE_LIST_LOCKED',
  /** A PKR price is above the DRAP-notified MRP in effect on one of its days (422). */
  'PRICE_ABOVE_MRP',
  /** A new MRP takes effect today or later; only a product's first MRP may start earlier (422). */
  'MRP_BACKDATED',
  /** The MRP is per another unit and no unit conversion links the two (422). */
  'MRP_UNIT_NOT_CONVERTIBLE',
  /** Quotations (M5 task 3; 0047): a version that has a newer version moves no more (409). */
  'QUOTATION_SUPERSEDED',
  /** The quotation is past its valid-until day: it cannot be approved, sent or accepted (422). */
  'QUOTATION_EXPIRED',
  /** 0048: a quotation with a line below its cost sheet is approved only with the QUOTATION_BELOW_COST step (422). */
  'BELOW_COST_APPROVAL_REQUIRED',
  /** 0089 (owner 2026-12-04): a stock adjustment of a GMP item is posted only with the STOCK_ADJUSTMENT_GMP step (QA Manager) (422). */
  'GMP_APPROVAL_REQUIRED',
  /** 0090 letters of credit: margin would go below zero (422). */
  'LC_MARGIN_INSUFFICIENT',
  /** Payments through an LC would exceed what the bank retired (422). */
  'LC_RETIREMENT_EXCEEDED',
  /** Bills retired would exceed the LC amount (422). */
  'LC_AMOUNT_EXCEEDED',
  /** An LC closes once its margin is zero and its retirements are settled (422). */
  'LC_NOT_SETTLED',
  /** The LC is for another vendor, currency or PO (422). */
  'LC_MISMATCH',
  /** Fixed assets (0091): a depreciation run for a month before the latest run, or a reversal of a run that is not the latest (409). */
  'RUN_OUT_OF_ORDER',
  /** Fixed assets (0091): the disposal date falls in or before a month already depreciated (422). */
  'DEPRECIATED_PAST_DISPOSAL',
  /** IPC checks (0092): a stage is signed with a result for every IPC check of its formula stage (422). */
  'IPC_RESULTS_INCOMPLETE',
  /** Printed packaging (0098): the output is verified only once every printed PM item issued to the batch is reconciled (422). */
  'PACKAGING_NOT_RECONCILED',
  /** 0048: a line asks for the formula cost but it cannot be computed (no formula, receipt cost or conversion) (422). */
  'FORMULA_COST_UNAVAILABLE',
  /** Sales orders (M5 task 4; 0049): a line's price is not its quotation's or the price list's on the order date (422). */
  'PRICE_MISMATCH',
  /** The quotation is not ACCEPTED, latest and valid on the order date, or is another customer's (422). */
  'QUOTATION_NOT_ORDERABLE',
  /** The DB confirms an order only with the credit check of that confirmation (422). */
  'CREDIT_CHECK_REQUIRED',
  /** M5 task 5 (0051): a contract (toll) product needs its quality agreement signed on or before the document date (422). */
  'QUALITY_AGREEMENT_REQUIRED',
  /** Production (M6 task 1; 0052): a batch needs the product's APPROVED master formula (422). */
  'FORMULA_NOT_APPROVED',
  /** Owner 2026-12-01 (0053): every line of a toll product's formula says who supplies it (CUSTOMER / ALBERT) (422). */
  'TOLL_SUPPLIER_REQUIRED',
  /** A CUSTOMER-supplied line of a toll batch is short of the customer's approved stock: release is blocked (422). */
  'TOLL_MATERIAL_SHORT',
  /** Owner 2026-12-03 (0070): a toll (contract) product is quoted per 1,000 units; the order line takes price ÷ 1000 (422). */
  'TOLL_PRICE_PER_1000_REQUIRED',
  /** Release check (M6 task 2): a material is short of APPROVED stock, or only held in lots that are not approved (422). */
  'MATERIAL_NOT_AVAILABLE',
  /** Issue by scan (M6 task 3; 0055): the scanned lot is not in the batch's lot plan (422). */
  'LOT_NOT_IN_PLAN',
  /** An earlier-expiring lot of the same material line still has planned quantity to issue (422). */
  'FEFO_VIOLATION',
  /** More than the lot plan still holds for the batch (issue), or than was issued (return) (422). */
  'ISSUE_EXCEEDS_PLAN',
  /** Owner 2026-12-01: no stage is signed and no output recorded while an issue of the batch waits for its checker (422). */
  'DISPENSING_NOT_VERIFIED',
  /** Batch stages (M6 task 4; 0056): an earlier stage is not signed yet (422). */
  'STAGE_OUT_OF_ORDER',
  /** The stage needs a line clearance verified by IPQA on the line it runs on (422). */
  'LINE_CLEARANCE_NOT_VERIFIED',
  /** The stage requires IPC notes (422). */
  'IPC_NOTES_REQUIRED',
  /** Release: the batch's master formula has no routing (stages) (422). */
  'ROUTING_REQUIRED',
  /** Release (0057): the batch's master formula has no yield range (422). */
  'YIELD_RANGE_REQUIRED',
  /** Output (0057): the FG item has no shelf life, so the lot's expiry cannot be set (422). */
  'SHELF_LIFE_REQUIRED',
  /** Batch close (M6 task 6; 0059): the output is outside the formula's yield range; a deviation is needed first (M7) (422). */
  'YIELD_OUT_OF_RANGE',
  /** Batch close: a production line the batch ran on has no cost rate in force on the close date (422). */
  'COST_RATE_MISSING',
  /** Batch close: the batch has no verified output entry (422). */
  'OUTPUT_NOT_VERIFIED',
  /** Cost rates (0059): the rate is in force (from today or earlier) and is never changed; enter a new dated rate (409). */
  'COST_RATE_IN_FORCE',
  /** The product (or its FG item) is not active (422). */
  'PRODUCT_NOT_ACTIVE',
  /** A formula quantity has no unit conversion to the material's base unit (422). */
  'UNIT_NOT_CONVERTIBLE',
  /** The API excess cannot be taken off the filler: no unit conversion from the API to the filler (422). */
  'FILLER_UNIT_MISMATCH',
  /** The API excess (potency adjustment) is as much as the filler or more (422). */
  'FILLER_INSUFFICIENT',
  'OPEN_DEVIATION',
  'DUPLICATE_REQUEST',
  /** Too many requests or password attempts from this IP / for this username; details.retryAfterSeconds (429). */
  'RATE_LIMITED',
  /** The request body is larger than the configured limit (413). */
  'PAYLOAD_TOO_LARGE',
  /** The request body is not valid JSON (400). */
  'MALFORMED_BODY',
  /** Planning (0107): the plan was already turned into requisitions / production orders (409). */
  'PLAN_ALREADY_ACTIONED',
  /** Bank reconciliation (0108): the matched lines do not add up (statement = book) (422). */
  'MATCH_AMOUNT_MISMATCH',
  /** Bank reconciliation (0108): adjusted bank balance differs from adjusted book balance, or the statement does not add up (422). */
  'RECONCILIATION_NOT_BALANCED',
  /** Bank reconciliation (0108): the month is locked; its statement lines and matches never change (409). */
  'RECONCILIATION_LOCKED',
  /** Controlled substances (0109): the order or receipt exceeds the remaining annual quota (422). */
  'CONTROLLED_QUOTA_EXCEEDED',
  /** Controlled substances (0109): the controlled API has no quota for the year (422). */
  'CONTROLLED_QUOTA_MISSING',
  'INTERNAL_ERROR',
] as const;
export type ErrorCode = (typeof ErrorCodes)[number];

export interface ApiError {
  error: { code: ErrorCode; message: string; details?: unknown };
}
