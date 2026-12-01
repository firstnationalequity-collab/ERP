# Progress

Current milestone: **M6 — Production** (in progress)

| Milestone | Status | Started | Finished | Notes |
| --- | --- | --- | --- | --- |
| M1 Foundation | Done | 17-11-2026 | 18-11-2026 | All 12 tasks, rules-review fixes A–F, first-QA-Manager bootstrap; CI run #13 green on `04ef009`; tag `m1` |
| M2 Masters & engines | Done | 18-11-2026 | 19-11-2026 | All 10 tasks; rules-review fixes (disposal witness 0020, deactivation guards 0021); owner answers 19-11 recorded; CI green; tag `m2` |
| M3 Procurement | Done | 25-11-2026 | 27-11-2026 | Tasks 1–6 + owner answers (0022–0033); check-rules fixes; CI run 45948188562 green on `900b052`; tag `m3` |
| M4 QC | Done | 27-11-2026 | 30-11-2026 | Tasks 1–6 (0034–0042), owner corrections in; expired lots → REJECTED (0042); Done-when tested; /check-rules clean after fixes; CI green on `fe6a2d4`; tag `m4` |
| M5 Sales | Done | 30-11-2026 | 01-12-2026 | Task 1 lot date correction (0043); task 2 price lists by date (0044); 2b price list approval + MRP cap (0045); test clock (0046); task 3 quotations (0047); 3b formula cost + below-cost step (0048); task 4 sales orders + credit hold (0049); owner fixes: lot cost incl. landed cost, credit-hold release exposure (0050); task 5 quality-agreement block (0051); task 6: Done-when test, demo/M5.md, /check-rules clean after fixes; CI green on `b6788d8`; tag `m5` |
| M6 Production | In progress | 01-12-2026 | | Fixed test date; tasks 1–5 orders, requirement, release, issue / return, stages + line clearance + resource hours, output / yield (0052–0057); owner toll supplier per line (0053), DISPENSING_NOT_VERIFIED (0056) |
| M7 QA & Dispatch | Not started | | | |
| M8 Finance & FBR | Not started | | | |
| M9 Dashboard & traceability | Not started | | | |
| M10 Hardening & staging | Not started | | | |
| M11 UAT & go-live | Not started | | | |

## Handoff (01-12-2026, M6 in progress: tasks 1–5 done, task 6 next)

**State:** We work on `main`, one commit per task, pushed. API tests need the Docker DB (`docker compose up -d`). `pnpm typecheck` clean; 910 tests green after M6 task 5 (849 API, 31 web, 30 shared). Task details: `docs/progress-log.md`.
**Working rule (owner 27-11, CLAUDE.md 11–12):** don't wait for answers; build the recommended answer, add a line to `docs/verification-list.md` and a PENDING OWNER row in decisions.md; stop only for a rule change, a hard-to-migrate structure change, or a failure you cannot fix.

**M6 plan** (build-plan M6; M5 history in `docs/progress-log.md`; defaults on verification-list Production / QA / Finance):
- [x] 0. Fixed test date 30-11-2026 for every DB test file, FY 2026-27 seeded (`test/clock.ts`); CI green on `f59fc61`.
- [x] 1. Production orders + material requirement (0052): `prod.production_orders` / `production_order_materials`, batch_no from BATCH, APPROVED formula, theoretical qty in base units; `GET /prod/orders/:id/requirement` = potency plan (`modules/production/potency.ts`; Done-when assay 98.2 % → 10.1833 kg). Production → Production orders page. Tests `modules/production/__tests__/{potency,orders}.test.ts`.
- [x] 1b. Owner 01-12 (0053): toll formula lines `supplied_by` CUSTOMER / ALBERT (required, approved with the formula); CUSTOMER = customer's lots only (short → TOLL_MATERIAL_SHORT), ALBERT = company lots, listed for M8 charging. Formula editor "Supplied by".
- [x] 2. Release check + reservation (0054): `GET /:id/release-check` (problems + lots not approved), `POST /:id/release` stores the lot plan (`prod.production_order_lots`) and reserves it; `/cancel` PLANNED (Planner) or RELEASED with nothing issued (Production Manager only, `prod.order.cancel_released`, owner 01-12). DB re-checks release. Done-when "release blocked if any material is not approved" tested.
- [x] 3. Issue by scan + dispensing checker; returns (0055): `prod.material_issues`; `POST /prod/orders/:id/issues` (Storekeeper, scan lot no + qty + e-sign PERFORMED; LOT_NOT_IN_PLAN / FEFO_VIOLATION / ISSUE_EXCEEDS_PLAN; ISSUE + MATERIAL_ISSUE; first issue → IN_PROCESS by SYSTEM), `/issues/:issueId/verify` (other user, `prod.stage.sign`, REVIEWED), `/returns` (reason). Batch drawer "Dispensing" panel.
- [x] 4. Stages, line clearance, resource hours (0056): production lines master (`master.production_line.manage`, PM); routing on the formula version (`PUT /master/formulas/:id/stages`, copied to new versions); release needs it (ROUTING_REQUIRED) and copies `prod.batch_stages`. `/prod/orders/:id/stages/:stageId/clearances` (prod.stage.sign, PERFORMED) → `/clearances/:id/verify|reject` (IPQA `qa.line_clearance.verify`, other user); `/stages/:stageId/sign` in order (STAGE_OUT_OF_ORDER, LINE_CLEARANCE_NOT_VERIFIED, IPC_NOTES_REQUIRED) with line + machine / labour hours. Owner 01-12: DISPENSING_NOT_VERIFIED (service + DB `prod.assert_dispensing_verified()`). Batch drawer "Stages" panel; Masters → Production lines.
- [x] 5. Output / yield doer + checker (0057): yield range on the formula version (release needs it, YIELD_RANGE_REQUIRED). `POST /prod/orders/:id/outputs` (prod.stage.sign, PERFORMED; all stages signed, DISPENSING_NOT_VERIFIED, SHELF_LIFE_REQUIRED) → `/outputs/:id/verify` (prod.output.verify, other user: FG lot = batch no in QUARANTINE at the provisional value, OUTPUT + FG_OUTPUT, QC sample request) or `/reject`. Toll: customer's lot, zero value. Batch drawer "Output and yield"; formula editor yield range. Tests `modules/production/__tests__/output.test.ts`.
- [ ] 6. Cost rates per line; batch close (BATCH_CLOSE approval, Production Manager e-sign): CONVERSION_ABSORB + `closeBatchCost`; LOT_EMPTY → production variance; → AWAITING_QA.
- [ ] 7. FG lots and QC: tests on the 0042 guard (QC cannot approve / reject FG; not dispatchable while UNDER_TEST).
- [ ] 7b. BMR PDF (owner 01-12): from recorded data, SHA-256 like the CoA, new version if data changes before QA release; QA reviews in M7.
- [ ] 8. Done-when test, demo/M6.md, /check-rules.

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
- Tests run on the fixed date 30-11-2026 (`test/clock.ts`) with FY 2026-27 seeded OPEN; `testPeriodId(client, date)` gives a period id; a file that creates / closes periods calls `ownFiscalPeriods()`. `glEqualsLedger()` and the §6 role check `expectJournal()` are in `__tests__/m3-done-when.test.ts`.
- Lot moves (0042): every lot status change must match `inv.lot_moves()` (key, e-sign meaning, reason). Tests walk lots with `moveLotForTest` (test/lot-fixtures.ts), never raw SQL as SYSTEM. FG lots go UNDER_TEST → RELEASED (no APPROVED). A lot's mfg / expiry dates change only with a QC date correction (0043, QUARANTINE / UNDER_TEST); never after approval.
- Prices (0044): price a line with `catalog.priceOn(q, auth, { customerId, itemId, uomId, currency, on })` (customer list, then general; `PRICE_NOT_FOUND`). A list whose first day is before today is fixed (`PRICE_LIST_IN_FORCE`); tests make a list "in the past" with `atDay(n, ...)` in masters.test.ts.
- Price lists / MRP (0045): only ACTIVE (approved) lists price anything; approve in tests with `approveList()` (sm submits, sm2 approves). Check every PKR sales price with `catalog.checkMrp(q, { itemId, uomId, currency, unitPrice, from, to })` (`PRICE_ABOVE_MRP`, `MRP_UNIT_NOT_CONVERTIBLE`; warning `MRP_MISSING`).
- Quotations (0047): `sales` module (`modules/sales`), master data only through `masters/sales-refs.service.ts`. Doc type QUOTATION_DISCOUNT, table `sales.quotations`; a version with a newer version moves no more.
- Costing (0048): `engines/costing` `formulaCostPer1000` is read-only (approved formula via `masters/costing-refs.service.ts`, receipt costs via `latestReceiptCosts`). `startApproval({ addRulesOf })` appends NONE-measure rule sets after the band (QUOTATION_BELOW_COST). Approval rules are never reactivated: a test that deactivates one runs last in its file.
- Sales orders (0049): `dispatched_qty`, `invoiced_amount`, `paid_amount` exist but stay 0 until M7 / M8; the DB refuses PARTIALLY_DISPATCHED / DISPATCHED / CLOSED today (M7 must widen `sales.guard_sales_orders`). Open AR reads the GL; tests seed an AR journal as SYSTEM until M8 has a SALES_INVOICE key. Quotation line ids change on every save / submit (lines are re-written): take them from the accepted version.
- Lot cost (owner 30-11): estimates read `latestLotCosts` (engines/inventory): the latest received own lot's `inv.lots.unit_cost` (landed cost included), with the receipt price beside it.
- Credit checks (0050): kind CONFIRM (confirm) or RELEASE (credit-hold release); both carry `other_held_amount` / `exposure_all_released`; ON_CREDIT_HOLD → CONFIRMED needs a RELEASE check of the same transaction. Contract products (0051): `assertSalesProducts(..., on)` also checks the quality agreement.
- Test clock (0046): one clock, `core.today()` (DB) / `companyToday()` (TS). Tests move the day with `setTestToday(date)` and go back with `resetTestToday()` (NODE_ENV=test only; reaches the DB through `withTransaction`, raw sessions read the test-DB default). Never disable a trigger in a test.
- Roles: `pnpm db:seed` adds keys from `docs/roles.md` that roles are missing. If it stops with `RoleBundleDriftError`, ask the owner per key and never remove keys yourself.

**Local dev DB:** migrated to 0039 (0040–0042 still to apply) and seeded (6400 + QC_SAMPLE rules; COA number series) (FINANCE_MANAGER has `fin.debit_note.reverse`). `demo.<role>` users (password = `DEV_DEMO_PASSWORD` in `.env`), FY 2026-27 periods OPEN, `demo.qa_manager` holds the QA countersign. Demo data loaded 27-11 (`pnpm db:seed:demo-data`: PO-2627-00001 APPROVED, PO-2627-00002 waiting for demo.finance_manager).
- Production (0057): output rows `prod.production_outputs` (one SIGNED / VERIFIED per batch; VERIFIED has lot_id + movement_id; `yield_in_range` false = deviation needed before close, task 6 / M7). The FG lot's provisional value = −Σ ISSUE / ISSUE_RETURN values of the batch. Task 6 close: require a VERIFIED output, all issues VERIFIED; toll batches have no FG value (ALBERT material stays in WIP).
- Production (0056): resource hours = signed `prod.batch_stages` (line, machine_hours, labour_hours) for task 6 costing. Test fixture `approvedFormula()` in orders.test.ts adds a 3-stage routing.
- Production (0055): `issued_qty` is written by the DB from `prod.material_issues` only; batch close (task 6) must require every ISSUE VERIFIED. (0052–0054): a RELEASED batch's lot plan is `prod.production_order_lots` (issued_qty for task 3); lines owned per `lineOwner()` (own / toll customer by `supplied_by`); reservations and movements name a batch as `refDocType 'PROD_ORDER'` (`PROD_ORDER_DOC`); master data only through `masters/production-refs.service.ts`; `planOrder()` gives the potency plan for any as-of date.
