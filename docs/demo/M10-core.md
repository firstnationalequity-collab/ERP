# M10 core enhancements demo (owner-approved, 03-12-2026)

Apply migrations from 0074, then run `pnpm db:seed` (adds the new keys and placeholder accounts) and `pnpm db:seed:demo-data`.
Sign in as the named demo users with `DEV_DEMO_PASSWORD`.

## 1. Inventory accounts per item category

1. As **demo.finance_manager**, open Finance → Inventory accounts. Each demo category shows its account (DM-API / DM-EXCIPIENT → 1313, DM-PACKING → 1312, DM-FG → 1316) and its own-stock value.
2. Create a new item category in Masters (as **demo.warehouse_manager**). Back in Inventory accounts it shows NOT MAPPED. Map it to 1311 with your e-signature.
3. Receive a GRN of an item in a mapped category; open its journal: the inventory line uses the category's account.
4. Change DM-PACKING (holding stock) from 1312 to 1314 with a reason. Expand the row: the change shows the value moved and an SJ journal (Dr 1314 / Cr 1312).
5. Finance → Reports → Inventory valuation: each inventory account shows stock ledger = GL, difference 0.

Must be refused:
- A GRN for an item whose category is NOT MAPPED ("no inventory account yet").
- Mapping to a liability, header or inactive account; mapping to the account it already has.
- The Accountant opening "Map" (no button; the API answers 403).
- A stock posting of DM-PACKING dated before the day it was remapped.
- A wrong password on the e-signature.

## 2. Extra issuance to a batch

1. As **demo.storekeeper**, open a RELEASED or IN_PROCESS batch (Production orders → Dispensing) and issue its planned lots of one material line in full.
2. Scan another APPROVED lot of that material, enter a quantity and click **Extra issue…**. Choose the line, give the reason, sign (PERFORMED); **demo.production_manager** enters their username and password in the same dialog (APPROVED).
3. The issue shows an EXTRA tag; a different person verifies it as for any issue. Its journal debits the batch's WIP.
4. Production → Extra issuances lists it with the reason and who authorised and checked it (values for Finance). Finance → Reports → Batch cost shows it under "of which extra issues"; the regenerated BMR has an "Extra issuances" section.

Must be refused:
- An extra issue while the line's planned lots still have quantity to issue (PLAN_NOT_EXHAUSTED).
- Since 04-12 (0077): extra issues above 5% of the line's plan without an OPEN deviation of the batch (DEVIATION_REQUIRED); raise one in QA → Deviations (as **demo.production_manager**) and pick it in the dialog; it then shows in Production → Extra issuances.
- A later-expiring lot while an earlier one is usable (FEFO), a lot on HOLD or in QUARANTINE, more than the lot's free stock.
- An authoriser who is not a Production Manager, or the Storekeeper authorising their own issue.
- A batch that is PLANNED, closed or cancelled.

## 3. Vendor payment approval: CFO → Director → Managing Director

Run `pnpm db:migrate` (0076) and `pnpm db:seed` (roles CFO, DIRECTOR, MANAGING_DIRECTOR; the old Finance Manager rule is replaced), then `pnpm db:seed:dev` (demo users for the new roles).

1. As **demo.ap_officer**, draft a vendor payment against a posted invoice and Submit. Its approval shows three steps: CFO (open), Director, Managing Director (waiting).
2. **demo.cfo** → My approvals → Approve (e-signature). The payment stays PENDING_APPROVAL; the Director step opens.
3. **demo.director**, then **demo.managing_director** approve. After the third signature the payment is APPROVED; **demo.ap_officer** posts it with the cheque / bank reference.
4. Draft another; the CFO approves, the Director rejects with a reason: the payment is back in DRAFT and the Managing Director step is skipped.

Must be refused:
- The Director or Managing Director approving before the earlier step (step not open yet).
- **demo.accountant** or **demo.finance_manager** approving (no step for their role).
- The AP Officer approving their own payment; one person approving two steps (even holding two of the roles).
- Admin → Approval rules: any other chain for VENDOR_PAYMENT, even with the Finance Manager countersign (APPROVAL_CHAIN_FIXED).
