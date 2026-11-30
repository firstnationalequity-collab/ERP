# Progress

Current milestone: **M5 — Sales** (tasks 1–3 done; M4 done, tag `m4`)

| Milestone | Status | Started | Finished | Notes |
| --- | --- | --- | --- | --- |
| M1 Foundation | Done | 17-11-2026 | 18-11-2026 | All 12 tasks, rules-review fixes A–F, first-QA-Manager bootstrap; CI run #13 green on `04ef009`; tag `m1` |
| M2 Masters & engines | Done | 18-11-2026 | 19-11-2026 | All 10 tasks; rules-review fixes (disposal witness 0020, deactivation guards 0021); owner answers 19-11 recorded; CI green; tag `m2` |
| M3 Procurement | Done | 25-11-2026 | 27-11-2026 | Tasks 1–6 + owner answers (0022–0033); check-rules fixes; CI run 45948188562 green on `900b052`; tag `m3` |
| M4 QC | Done | 27-11-2026 | 30-11-2026 | Tasks 1–6 (0034–0042), owner corrections in; expired lots → REJECTED (0042); Done-when tested; /check-rules clean after fixes; CI green on `fe6a2d4`; tag `m4` |
| M5 Sales | In progress | 30-11-2026 | | Task 1 lot date correction (0043); task 2 price lists by date (0044); 2b price list approval + MRP cap (0045); test clock (0046); task 3 quotations (0047); 3b formula cost + below-cost step (0048); task 4 sales orders + credit hold (0049) |
| M6 Production | Not started | | | |
| M7 QA & Dispatch | Not started | | | |
| M8 Finance & FBR | Not started | | | |
| M9 Dashboard & traceability | Not started | | | |
| M10 Hardening & staging | Not started | | | |
| M11 UAT & go-live | Not started | | | |

## Handoff (30-11-2026, M5 tasks 1–4 done; task 5 next)

**State:** We work on `main`, one commit per task, pushed. API tests need the Docker DB (`docker compose up -d`). `pnpm typecheck` clean; 849 tests green after M5 task 4 (788 API, 31 web, 30 shared). Task details: `docs/progress-log.md`.
**Working rule (owner 27-11, CLAUDE.md 11–12):** don't wait for answers; build the recommended answer, add a line to `docs/verification-list.md` and a PENDING OWNER row in decisions.md; stop only for a rule change, a hard-to-migrate structure change, or a failure you cannot fix.

**M5 plan** (build-plan M5; M4 history in `docs/progress-log.md`):
- [x] 1. Lot date correction (0043; owner confirmed 30-11, CLAUDE.md rule 1 reworded): QC Manager (`qc.lot.correct_dates`), QUARANTINE / UNDER_TEST material lots, e-sign APPROVED (subject = new dates), reason, supplier CoA attached to the sample request (`qc.sample_requests` now a GMP attachment target); `qc.lot_date_corrections` insert-only; DB locks mfg / expiry (and retest) except with a correction. QC → Lot disposition → "Date correction". Tests `modules/qc/__tests__/lot-dates.test.ts`; demo/M5.md.
- [x] 2. Customers and price lists (0044; agent defaults, verification-list Sales): customers complete from M2. Price lists: one active list per customer / currency per day (DB exclusion), lookup `GET /master/prices` (customer list, then general; `catalog.priceOn` for quotations / orders), a list in force is fixed (DB guards), no backdating, "New prices" = supersede. Sales menu group + Price lookup page. Tests in `masters.test.ts`.
- [x] 2b. Price list approval + MRP cap (0045; owner request 30-11, details agent defaults, verification-list Sales / Regulatory): lists DRAFT → PENDING_APPROVAL → ACTIVE (PRICE_LIST approval, Sales Manager, `master.price.approve`; creator / submitter ≠ approver; approved = locked; "New prices" = DRAFT copy, old list ends on approval). `master.product_mrps` (per pack, from a day, insert-only, QA countersign); `catalog.checkMrp` caps every PKR price (lines, submit, approval, lookup; DB too); no MRP = warning. Products → MRP drawer; price list Submit + MRP column. Tests in `masters.test.ts`.
- [x] 3. Quotations (0047; agent defaults, verification-list Sales): `sales.quotations` + lines with a cost sheet per 1,000 per line (amounts); discount vs list price on the quotation date (`catalog.priceOn`), else the sheet price; QUOTATION_DISCOUNT approval on the largest line discount (≤5% SM, >5% SM then FM; creator / submitter ≠ approver); MRP cap over quotation date … valid-until; DRAFT → PENDING_APPROVAL → APPROVED → SENT → ACCEPTED / LOST; Revise = new DRAFT version, old one `QUOTATION_SUPERSEDED`. Sales → Quotations. Tests `modules/sales/__tests__/quotations.test.ts`.
- [x] 3b. Quotation costing (0048; owner request 30-11, details agent defaults, verification-list Sales / Finance): RM / PM per 1,000 pre-filled by `engines/costing` `formulaCostPer1000` (approved formula × latest posted receipt cost; `GET /sales/formula-cost`); line stores source FORMULA_COST / MANUAL + computed value + gaps (blank bucket marked; FORMULA_COST on a blank bucket = `FORMULA_COST_UNAVAILABLE`); a line below cost adds the QUOTATION_BELOW_COST step (Finance Manager) after the band (`startApproval` `addRulesOf`; DB `BELOW_COST_APPROVAL_REQUIRED`). Tests `modules/sales/__tests__/quotation-costing.test.ts`.
- [x] 4. Sales orders + credit check (0049; agent defaults, verification-list Sales / Finance): `sales.sales_orders` + lines priced from an ACCEPTED quotation line or `priceOn` (never typed; DB `PRICE_MISMATCH`); confirm = credit check (open AR from the GL `customerBalance` + unbilled confirmed orders + this order in PKR via `rateOn`) kept in insert-only `sales.credit_checks`; over limit → ON_CREDIT_HOLD + SO_CREDIT approval on the excess (Finance Manager; rejection → DRAFT); cancel while nothing is dispatched. Sales → Sales orders, Credit hold (FM). Tests `modules/sales/__tests__/orders.test.ts` (incl. the Done-when).
- [ ] 5. Quality-agreement block on contract (toll) products.
- [ ] 6. Close-out: Done-when test (over-limit order waits on ON_CREDIT_HOLD until the Finance Manager approves), /check-rules, demo/M5.md.

**Done 30-11:** test clock (0046); task 3 quotations (0047); 3b quotation costing (0048); task 4 sales orders + credit hold (0049; the Done-when is tested in orders.test.ts). **Next:** M5 task 5 (quality-agreement block: quotations / orders for a contract product need its `quality_agreement_signed_on`), then task 6 close-out (/check-rules, demo). Local dev DB: `pnpm db:migrate` + `pnpm db:seed` + `pnpm db:seed:dev` (0040–0049; demo.sales_manager2, QUOTATION / SALES_ORDER series, QUOTATION_BELOW_COST rule) before the demo.
**Carried to M7** (build-plan M7): QA release conditions in the DB (every test reviewed and passed, no open OOS, batch closed for production lots); 0042 lists those moves by key only. Widen `qa.lot_rejections` to HOLD → REJECTED.

**Open questions for the owner:** see `docs/verification-list.md` (QC / QA sections hold the M4 defaults with how to verify; standing go-live items under Finance / QA / Management).

**Rules the code already relies on (M3+):**
- A module posts stock in ONE `withTransaction`: `postMovement` then `postStockJournal`. Corrections: `reverseMovements` then `reverseStockJournal` (it compares the journal's INVENTORY lines, so a journal with `otherLines` is mirrored whole; pass `key` for an alternative reversal key). Transfers post no journal. Toll rows post nothing.
- Disposal (rule 1, `0020`): `verifyWitness(..., disposalSubject(type, lot, qty))` BEFORE the transaction; then `postMovement({ witness })`, `postStockJournal`, `closeDisposedLot` when the lot is empty. Reversing a disposal needs its own witness (`disposalSubject(..., true)`); a DESTROYED / RETURNED lot never moves again.
- Masters still in use cannot be deactivated (`0021`, IN_USE). An item becomes ACTIVE only while its UoM, category and tax code are active.
- The actor must hold the event's key (`JournalPostingKeys`; alternatives `JournalAlternativeKeys`; reversal keys `JournalReversalKeys` / `JournalReversalAlternativeKeys`).
- Payables: AP lines carry `vendorId` (also GRNI on receipts and WHT payable). Open = invoice total − POSTED payments − POSTED debit notes; as of a date: documents in force that day (`inForce`).
- Unwinding order: payment / debit note → invoice → GRN (each refuses IN_USE while the later document is in force).
- Never write `inv.stock_balances`. Lock lots and balances `FOR UPDATE` in the engine. Raw-SQL lot inserts need `source`. DISPATCH and SALES_RETURN need `customerId`.
- An FG lot is created only under `prod.output.verify`. DISPATCH needs `closeBatchCost` first and an ACTIVE customer.
- The DB refuses, at COMMIT, any empty lot that still holds value; the rounding sweep in `postStockJournal` handles this.
- Test DBs have no fiscal periods; tests that post must create them. `glEqualsLedger()` and the §6 role check `expectJournal()` are in `__tests__/m3-done-when.test.ts`.
- Lot moves (0042): every lot status change must match `inv.lot_moves()` (key, e-sign meaning, reason). Tests walk lots with `moveLotForTest` (test/lot-fixtures.ts), never raw SQL as SYSTEM. FG lots go UNDER_TEST → RELEASED (no APPROVED). A lot's mfg / expiry dates change only with a QC date correction (0043, QUARANTINE / UNDER_TEST); never after approval.
- Prices (0044): price a line with `catalog.priceOn(q, auth, { customerId, itemId, uomId, currency, on })` (customer list, then general; `PRICE_NOT_FOUND`). A list whose first day is before today is fixed (`PRICE_LIST_IN_FORCE`); tests make a list "in the past" with `atDay(n, ...)` in masters.test.ts.
- Price lists / MRP (0045): only ACTIVE (approved) lists price anything; approve in tests with `approveList()` (sm submits, sm2 approves). Check every PKR sales price with `catalog.checkMrp(q, { itemId, uomId, currency, unitPrice, from, to })` (`PRICE_ABOVE_MRP`, `MRP_UNIT_NOT_CONVERTIBLE`; warning `MRP_MISSING`).
- Quotations (0047): `sales` module (`modules/sales`), master data only through `masters/sales-refs.service.ts`. Doc type QUOTATION_DISCOUNT, table `sales.quotations`; a version with a newer version moves no more.
- Costing (0048): `engines/costing` `formulaCostPer1000` is read-only (approved formula via `masters/costing-refs.service.ts`, receipt costs via `latestReceiptCosts`). `startApproval({ addRulesOf })` appends NONE-measure rule sets after the band (QUOTATION_BELOW_COST). Approval rules are never reactivated: a test that deactivates one runs last in its file.
- Sales orders (0049): `dispatched_qty`, `invoiced_amount`, `paid_amount` exist but stay 0 until M7 / M8; the DB refuses PARTIALLY_DISPATCHED / DISPATCHED / CLOSED today (M7 must widen `sales.guard_sales_orders`). Open AR reads the GL; tests seed an AR journal as SYSTEM until M8 has a SALES_INVOICE key. Quotation line ids change on every save / submit (lines are re-written): take them from the accepted version.
- Test clock (0046): one clock, `core.today()` (DB) / `companyToday()` (TS). Tests move the day with `setTestToday(date)` / `setTestToday(null)` (NODE_ENV=test only; reaches the DB through `withTransaction`). Never disable a trigger in a test.
- Roles: `pnpm db:seed` adds keys from `docs/roles.md` that roles are missing. If it stops with `RoleBundleDriftError`, ask the owner per key and never remove keys yourself.

**Local dev DB:** migrated to 0039 (0040–0042 still to apply) and seeded (6400 + QC_SAMPLE rules; COA number series) (FINANCE_MANAGER has `fin.debit_note.reverse`). `demo.<role>` users (password = `DEV_DEMO_PASSWORD` in `.env`), FY 2026-27 periods OPEN, `demo.qa_manager` holds the QA countersign. Demo data loaded 27-11 (`pnpm db:seed:demo-data`: PO-2627-00001 APPROVED, PO-2627-00002 waiting for demo.finance_manager).
