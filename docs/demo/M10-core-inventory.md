# Demo: stock adjustments and cycle counts (core enhancement 4)

Run `pnpm db:migrate` (0078, 0089) and `pnpm db:seed` (number series SA / CC, stock adjustment bands, CFO key). Use a lot with stock, e.g. one received in the M3 demo.

## Stock adjustment
1. **demo.warehouse_manager** → Warehouse → Stock adjustments → New adjustment: reason Damaged, one OUT line (type the lot number, pick lot at location), quantity 1 → Save → Submit for approval. Status PENDING_APPROVAL, value shown to Finance.
2. **demo.finance_manager** → My approvals → open it (lines shown) → Approve (e-signature). Still pending.
3. **demo.qa_manager** approves (the QA step appears only because the lot is a GMP item: RM / PM / API / EXCIPIENT / BULK / FG). Expected: POSTED, lot balance down by 1, journal SJ-… (inventory loss / inventory).
3b. Same for a CONSUMABLE or SPARE lot: only **demo.finance_manager** approves; the QA Manager has no step.
4. Repeat with Found stock, IN, a quantity worth more than PKR 100,000: after Finance (and QA for a GMP item) **demo.cfo** must approve too.

## Cycle count
5. **demo.warehouse_manager** → Warehouse → Cycle counts → New count sheet, pick a location (or class A). Every lot with stock is listed, whatever its status (column Lot status: quarantine, hold, rejected …).
6. **demo.storekeeper** opens it: no book quantities shown. Enter every line (one lot 1 short) → Submit count. Expected COUNTED, the variance column shows −1.
7. **demo.warehouse_manager** → Propose adjustment: a COUNT_VARIANCE adjustment SA-… opens in My approvals.
8. Finance Manager and QA Manager approve. Expected: adjustment POSTED, count CLOSED, every lot keeps its status. A variance on a REJECTED lot stays on the count and is not in the adjustment.

Must be refused:
- The Warehouse Manager approving their own adjustment; the counter approving the count's adjustment (SEGREGATION_OF_DUTIES).
- Damaged / Spillage / Loss as an IN line, Found stock as an OUT line; taking out more than the lot holds (INSUFFICIENT_STOCK); a date in the future.
- The QA Manager approving a consumable-only adjustment (no step).
- Editing a submitted or posted adjustment (a correction is a new adjustment).
- Submitting a count with an uncounted line; the Storekeeper creating a sheet or proposing an adjustment.
