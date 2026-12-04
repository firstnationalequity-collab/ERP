# Progress

Current milestone: **M10 — Hardening and staging**, part A (security and operations code) built 03-12-2026; part B and the staging deploy wait for the company

| Milestone | Status | Started | Finished | Notes |
| --- | --- | --- | --- | --- |
| M1 Foundation | Done | 17-11-2026 | 18-11-2026 | All 12 tasks, rules-review fixes A–F, first-QA-Manager bootstrap; CI run #13 green on `04ef009`; tag `m1` |
| M2 Masters & engines | Done | 18-11-2026 | 19-11-2026 | All 10 tasks; rules-review fixes (disposal witness 0020, deactivation guards 0021); owner answers 19-11 recorded; CI green; tag `m2` |
| M3 Procurement | Done | 25-11-2026 | 27-11-2026 | Tasks 1–6 + owner answers (0022–0033); check-rules fixes; CI run 45948188562 green on `900b052`; tag `m3` |
| M4 QC | Done | 27-11-2026 | 30-11-2026 | Tasks 1–6 (0034–0042), owner corrections in; expired lots → REJECTED (0042); Done-when tested; /check-rules clean after fixes; CI green on `fe6a2d4`; tag `m4` |
| M5 Sales | Done | 30-11-2026 | 01-12-2026 | Task 1 lot date correction (0043); task 2 price lists by date (0044); 2b price list approval + MRP cap (0045); test clock (0046); task 3 quotations (0047); 3b formula cost + below-cost step (0048); task 4 sales orders + credit hold (0049); owner fixes: lot cost incl. landed cost, credit-hold release exposure (0050); task 5 quality-agreement block (0051); task 6: Done-when test, demo/M5.md, /check-rules clean after fixes; CI green on `b6788d8`; tag `m5` |
| M6 Production | Done | 01-12-2026 | 03-12-2026 | Fixed test date; tasks 1–5 orders, requirement, release, issue / return, stages + line clearance + resource hours, output / yield (0052–0057); owner FG expiry in months (0058); task 6 cost rates + batch close (0059); owner toll supplier per line (0053), DISPENSING_NOT_VERIFIED (0056); Codex PR #1 task 7 tests, PR #2 task 7b BMR PDF (0060); task 8 Done-when test 03-12 |
| M7 QA & Dispatch | Done | 01-12-2026 | 03-12-2026 | Codex PR #3 part A deviations + QA release (0061), PR #4 part B delivery orders, dispatch, returns (0062); reviewed 03-12; owner 03-12: rule 2 wording, invoice from dispatched lines, proof of delivery as is; Done-when test 03-12 |
| M8 Finance & FBR | Built, reviewed | 02-12-2026 | | Codex PRs #5 AR (0063), #6 reports + period close (0064), #7 FBR (0065); reviewed 03-12 (fixes 0068, 0069, 0072); owner 03-12: toll per 1,000 → order per unit (0070), JV cancel (0071), reconciliation per category |
| M9 Dashboard & traceability | Built, reviewed | 03-12-2026 | | Codex PR #8 (0066–0067) dashboard, traceability + recall PDF, document search; reviewed 03-12 (dashboard = reports / GL incl. toll + receipts; trace complete; scoping) |
| M10 Hardening & staging | Part A built | 03-12-2026 | | Security headers, CORS, rate limits, config guard, reference seed + admin bootstrap, health / ready, backups + restore test (CI), Dockerfiles + prod compose, code split + 0073 indexes; Sentry, S3 driver, staging deploy open |
| M11 UAT & go-live | Not started | | | |

## Handoff (03-12-2026, M10 part A built: security and operations)

**State:** We work on `main`, one commit per item, pushed. API tests need the Docker DB (`docker compose up -d`); the review worktree runs them on `albert_erp_review_test`. `pnpm typecheck` and `pnpm build` clean (build fails on a chunk over budget); 1111 tests green (1047 API, 34 web, 30 shared) on 04-12. M6–M9 checklists closed: details in `docs/progress-log.md` and decisions.md.
**Working rule (owner 27-11, CLAUDE.md 11–12):** don't wait for answers; build the recommended answer, add a line to `docs/verification-list.md` and a PENDING OWNER row in decisions.md; stop only for a rule change, a hard-to-migrate structure change, or a failure you cannot fix.

**M10 part A** (owner brief 03-12: code only, deployment is the company's job; choices in decisions.md "M10 item n", verification list Management):
- [x] 1. HTTP security (`core/http-security.ts`): deny-all API CSP, exact-origin CORS (others 403), body limit, MALFORMED_BODY / PAYLOAD_TOO_LARGE, 500 = request id only; refresh cookie flags tested.
- [x] 2. Rate limits (`core/rate-limit.ts`): login + every password re-check per IP and username, API per IP; 429 + Retry-After; logged without passwords.
- [x] 3. `parseEnv` refuses weak production config; `seed-reference` (no users) + one-time `bootstrap-admin`; esbuild bundles `dist/*.js`.
- [x] 4. `/health`, `/ready` (DB, migrations, pg-boss); pino request ids, no headers / bodies in logs.
- [x] 5. `scripts/backup.sh`, `restore.sh`, `restore-test.sh` (CI step after tests); `docs/operations.md`.
- [x] 6. Dockerfiles (api: Node 26 non-root, tini; web: nginx-unprivileged, SPA fallback, CSP), `docker-compose.prod.yml` (api, web, db, nightly backup; secrets only from env), `.dockerignore`.
- [x] 7. Web split by module (main 1.93 MB → 96 kB) + chunk budget; 0073 report indexes; audit table list by index walk.
- [x] 8. Tests: env-config, http-security, rate-limit, health (/ready), bootstrap-admin, audit table list, route-permissions (every route: login + key, listed exceptions).
- [ ] Part B (owner to decide, verification list): Sentry, S3 attachment driver, staging deploy by the company; then M10 Done-when "staging identical to production".

**Core enhancements** (owner 03-12; stock / posting / approval engines, so built here, not by Codex; choices in decisions.md "Core enhancement n"; demo `docs/demo/M10-core.md`, item 4 `docs/demo/M10-core-inventory.md`):
- [x] 1. Inventory account per item category (0074): `fin.inventory_account_map`, Finance → Inventory accounts, reclass journal on remap, valuation per account. Test fixtures create categories with `mappedCategorySql()` (test/inventory-accounts.ts).
- [x] 2b. Owner 03-12: extra issues above `prod.extra_issue.deviation_pct` (5 %) of the line's plan name an OPEN deviation of the batch (0077; service + DB; DEVIATION_REQUIRED / DEVIATION_NOT_OPEN). Items 1 and 2 designs owner-confirmed.
- [x] 2. Extra issuance (0075): extra lot-plan row authorised by the Production Manager (witness e-signature), plan must be issued first, normal ISSUE checks; BMR section, batch cost column, Production → Extra issuances.
- [x] 3. Multi-level payment approval (0076): AP Officer creates / submits; CFO → Director → Managing Director (new roles), three people, none the creator; chain fixed in code (`RequiredApprovalChains`, APPROVAL_CHAIN_FIXED) and re-checked by the DB; Finance Manager off payment approval; seed swaps the old FM default. Test helper `test/payment-approvals.ts`.
- [x] 4. Stock adjustments + cycle counting (0078, `modules/inventory`, `/api/v1/inv`): reason codes, value bands (≤ 100,000 FM + QA; above, CFO after them), posted by the last approver (movements + STOCK_ADJUSTMENT journal); count sheets by location / ABC class, blind count, variance → COUNT_VARIANCE proposal → approval → posting closes the count; Warehouse menu; adjustment preview in My approvals.
- [x] 4b. Owner corrections 04-12 (0089): count sheets list ALL lots with stock, any status, and never change a status (a REJECTED lot's variance is recorded, not adjusted); the QA Manager step joins stock adjustments only for GMP item types (rule set STOCK_ADJUSTMENT_GMP via `startApproval({ withRulesOf })`, DB GMP_APPROVAL_REQUIRED). Core 2–4 defaults owner-confirmed.

**Core items 04-12** (owner-approved; posting / stock engines; migrations from 0089 up; demo `docs/demo/M10-core-finance.md`):
- [x] LC postings (PRC-05, 0090): Procurement → Letters of credit; margin deposit, bank charges, retirement, margin refund with journals (accounts 1250 / 1260 / 6500, Finance to confirm); vendor payment through the LC credits LC retirement clearing; landed cost names the LC; FM reverses with e-signature.
- [x] Fixed assets (FIN-06, 0091): Finance → Fixed assets (register, capitalise, monthly run idempotent per month, FM reversal / disposal with e-signature), categories with own accounts (engine resolves by asset category), register + schedule reports, balance sheet by category.
- [x] IPC results against limits (PRD-05, 0092): checks with limits per formula stage (Stages editor, locked once approved, copied to new versions); one result per check at stage sign-off, out-of-limit flagged, signed only naming an OPEN deviation of the batch; DB re-check at commit.
- [x] Printed packaging reconciliation (PRD-06, 0093): printed flag on PM items (QA countersign); per printed line issued = used + destroyed + returned within `prod.packaging.tolerance_pct` (default 0), else an OPEN deviation; output verification waits for it (PACKAGING_NOT_RECONCILED); Production order → Printed packaging reconciliation.

- [ ] 5. Budget check on requisitions (PRC-04) and the review of Codex PRs #9 / #10: **wait until PR #9 is merged** (owner 04-12). PRs #9 / #10 use migrations 0078–0088 on their branches; ours start at 0089.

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
- Tests run on the fixed date 30-11-2026 (`test/clock.ts`) with FY 2026-27 seeded OPEN; `testPeriodId(client, date)` gives a period id; a file that creates / closes periods calls `ownFiscalPeriods()`. `glEqualsLedger()` is in `test/gl-ledger.ts`; the §6 role check `expectJournal()` is in `__tests__/m3-done-when.test.ts`.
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
- Production (0057–0059): one VERIFIED output per batch (lot_id + movement_id). Close = `modules/production/closes.service.ts` (approval handler BATCH_CLOSE); M7 batch release must require `prod.batch_closes` and add the deviation path for YIELD_OUT_OF_RANGE. FG expiry: `fgExpiryDate` / `master.fg_expiry_date` (FG items carry `shelf_life_months`; existing local FG items need months set).
- Production (0056): resource hours = signed `prod.batch_stages` (line, machine_hours, labour_hours) for task 6 costing. Test fixture `approvedFormula()` in orders.test.ts adds a 3-stage routing.
- Production (0055): `issued_qty` is written by the DB from `prod.material_issues` only; batch close (task 6) must require every ISSUE VERIFIED. (0052–0054): a RELEASED batch's lot plan is `prod.production_order_lots` (issued_qty for task 3); lines owned per `lineOwner()` (own / toll customer by `supplied_by`); reservations and movements name a batch as `refDocType 'PROD_ORDER'` (`PROD_ORDER_DOC`); master data only through `masters/production-refs.service.ts`; `planOrder()` gives the potency plan for any as-of date.
