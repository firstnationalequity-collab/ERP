# Progress

Current milestone: **M5 — Sales** (not started; M4 done, tag `m4`)

| Milestone | Status | Started | Finished | Notes |
| --- | --- | --- | --- | --- |
| M1 Foundation | Done | 17-11-2026 | 18-11-2026 | All 12 tasks, rules-review fixes A–F, first-QA-Manager bootstrap; CI run #13 green on `04ef009`; tag `m1` |
| M2 Masters & engines | Done | 18-11-2026 | 19-11-2026 | All 10 tasks; rules-review fixes (disposal witness 0020, deactivation guards 0021); owner answers 19-11 recorded; CI green; tag `m2` |
| M3 Procurement | Done | 25-11-2026 | 27-11-2026 | Tasks 1–6 + owner answers (0022–0033); check-rules fixes; CI run 45948188562 green on `900b052`; tag `m3` |
| M4 QC | Done | 27-11-2026 | 30-11-2026 | Tasks 1–6 (0034–0042), owner corrections in; expired lots → REJECTED (0042); Done-when tested; /check-rules clean after fixes; CI green on `fe6a2d4`; tag `m4` |
| M5 Sales | Not started | | | |
| M6 Production | Not started | | | |
| M7 QA & Dispatch | Not started | | | |
| M8 Finance & FBR | Not started | | | |
| M9 Dashboard & traceability | Not started | | | |
| M10 Hardening & staging | Not started | | | |
| M11 UAT & go-live | Not started | | | |

## Handoff (30-11-2026, M4 done and tagged `m4`; M5 next)

**State:** We work on `main`, one commit per task, pushed. API tests need the Docker DB (`docker compose up -d`). `pnpm typecheck` clean; 786 tests green after task 6 (728 API, 28 web, 30 shared). Task details: `docs/progress-log.md`.
**Working rule (owner 27-11, CLAUDE.md 11–12):** don't wait for answers; build the recommended answer, add a line to `docs/verification-list.md` and a PENDING OWNER row in decisions.md; stop only for a rule change, a hard-to-migrate structure change, or a failure you cannot fix.

**M4 plan** (build-plan M4; all done):
- [x] 1–5. Specs (0034), sampling / results / review (0035–0036), disposition (0037–0038), re-test + CoA (0039), OOS + CoA versions (0040), nightly job (0041).
- [x] Owner rule change 30-11 (0042): EXPIRED → REJECTED by the QC Manager (material; category EXPIRED, e-sign; Lot disposition) or the QA Manager (FG / return; `qa.lot_rejections`; QA → Expired lots, `/api/v1/qa/lots`), then the witnessed disposal. Expiry date locked (`EXPIRY_LOCKED`); EXPIRED has no other move. The nightly job also moves RELEASED → EXPIRED. `inv.lot_moves()`: every lot move checked by key / e-sign / reason in the DB (closes the HOLD / lift key gap). CLAUDE.md rule 1 and architecture §4 updated.
- [x] 6. Close-out: `modules/qc/__tests__/m4-done-when.test.ts`, `modules/qa/__tests__/expired-lots.test.ts`, GRN reversal refused once sampled (`grn.test.ts`); /check-rules since m3: no rule broken, 6 findings fixed (progress-log 30-11); demo/M4.md steps 14–17.

**Next (new chat):** **M5 Sales** (`/milestone M5`). First task (owner 30-11): controlled correction of mfg / expiry / retest dates while a lot is QUARANTINE or UNDER_TEST (QC Manager, e-signature, reason, CoA attachment required, audited; refused once APPROVED / RELEASED or later; service + DB + tests; build-plan M5). It loosens 0042 `EXPIRY_LOCKED` for exactly that case: confirm with the owner that this sits with rule 1 ("expiry is never extended") as a pre-approval correction. Local dev DB: `pnpm db:migrate` + `pnpm db:seed` (0040–0042) before the demo.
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
- Lot moves (0042): every lot status change must match `inv.lot_moves()` (key, e-sign meaning, reason). Tests walk lots with `moveLotForTest` (test/lot-fixtures.ts), never raw SQL as SYSTEM. FG lots go UNDER_TEST → RELEASED (no APPROVED). A lot's expiry date never changes.
- Roles: `pnpm db:seed` adds keys from `docs/roles.md` that roles are missing. If it stops with `RoleBundleDriftError`, ask the owner per key and never remove keys yourself.

**Local dev DB:** migrated to 0039 (0040–0042 still to apply) and seeded (6400 + QC_SAMPLE rules; COA number series) (FINANCE_MANAGER has `fin.debit_note.reverse`). `demo.<role>` users (password = `DEV_DEMO_PASSWORD` in `.env`), FY 2026-27 periods OPEN, `demo.qa_manager` holds the QA countersign. Demo data loaded 27-11 (`pnpm db:seed:demo-data`: PO-2627-00001 APPROVED, PO-2627-00002 waiting for demo.finance_manager).
