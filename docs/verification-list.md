# Verification list

Choices built with the agent's recommended answer (CLAUDE.md workflow 11, owner instruction 27-11-2026), and standing items the business must supply or confirm before go-live. Each also has a "PENDING OWNER" row in `docs/decisions.md` where it was a build choice.

Line format: date · milestone · what was decided · why · who must verify · how to verify.
When an item is verified, strike it through and add "verified DD-MM-YYYY by <name>"; record the answer in decisions.md.

## Finance
- 18-11-2026 · M2 · Placeholder chart of accounts (34 accounts, one stock account 1310, WIP 1320, GRNI, clearing, revenue, COGS, variances), 39 default posting rules, ST-18 and WHT-153-1A/1B codes · no chart given · Finance · import the real chart (M11 importer) and check every posting rule maps to the right account
- 18-11-2026 · M2 · Account 5400 "Rounding difference - stock values" (expense under 5000) · rounding sweep needs an account · Finance · confirm account, type and place in the chart
- 19-11-2026 · M2/M6 · Conversion cost left when the whole FG lot left before batch close → production-variance expense account (placeholder) · owner Q11 answer needs an account · Finance · name the account before M6
- 25-11-2026 · M3 · Landed-cost corrections: Purchase Officer enters, Finance Manager posts with e-signature (`purch.landed_cost.correct`); split by the original's allocation; one currency/basis; total corrections ≤ original; rate re-read at posting; GD amounts in the charge currency · not stated · Finance · post a correction in staging and check the split per lot and the journal
- 26-11-2026 · M3 · Exchange gain/loss account 6300 (placeholder, role EXCHANGE_DIFFERENCE) · IAS 21 differences need an account · Finance · confirm the account
- 27-11-2026 · M3 · WHT base is per WITHHOLDING code (seeded INCL_SALES_TAX, unconfirmed); WHT posts only once rate, non-filer rate and base are confirmed; a never-checked vendor pays the non-filer rate; filer check stale after `purch.vendor.filer_check_max_days` = 30 · not stated · Finance · confirm each WHT code's rates and base in Tax codes; confirm the 30-day staleness
- 27-11-2026 · M3 · Invoice/payment reversal by Finance Manager only, e-signature REVERSED; invoice not reversed while a payment or debit note names it; debit notes DN-{FY}-{SEQ:5}, approval matrix DEBIT_NOTE (one band, Finance Manager), PRICE_CLAIM / SHORT_SUPPLY / RETURN_TO_VENDOR rules · not stated · Finance · run demo/M3.md steps 15–19 and check the journals
- 27-11-2026 · M4 · Account 6400 "QC sample expense" (placeholder, expense under 6000): QC samples (SAMPLE_ISSUE, event QC_SAMPLE) are debited here at the lot's cost · owner correction 27-11 needs an account · Finance · confirm the account (or map QC_SAMPLE_EXPENSE per item category in Posting rules) and check one sample's journal
- Standing · M8 · Chart of accounts (real, with codes) · go-live blocker · Finance · import file reviewed and signed off
- Standing · M3/M8 · WHT rates and base per section (filer / non-filer) · go-live blocker · Finance · each code's rates confirmed in the Tax codes screen
- Standing · M5/M8 · Sales tax per product (standard, reduced, exempt, zero-rated) · pharma products differ · Finance · tax code set on every FG item
- Standing · M1/M3/M5 · Approval limits (PO, quotation discount, SO credit, vendor payment, stock adjustment, debit note) · placeholders seeded · Finance + Management · approval matrix screen matches the signed delegation of authority
- Standing · M2 · Costing method (IAS 2): lot-actual cost (receipt price + landed cost), no moving average · confirm it suits the auditors · Finance · auditor sign-off
- Standing · M2–M8 · Special accounts: rounding (5400), price/usage variances, exchange (6300), advance tax (import IT), sales returns · placeholders · Finance · each mapped in Posting rules
- Standing · M6 · Conversion cost method (machine-hour / labour rate / overhead %) · needed for batch cost · Finance + Production · `fin.cost_rates` filled per line and one batch costed by hand
- Standing · M8 · FBR / PRAL access (POS ID, sandbox and production credentials) · FBR integration · Finance + Management · sandbox invoice accepted

## QA
- 18-11-2026 · M2 · Return limit per customer: `customer_id` required on DISPATCH and SALES_RETURN, returns counted from the original lot and its return lots; a deactivated customer may still return goods · not stated · QA + Sales · return more than dispatched to one customer and check it is refused
- 25-11-2026 · M3 · Material lot number ML{YY}-{SEQ:5}, reset each calendar year · no format given · QA · confirm the format against the SOP
- 27-11-2026 · M4 · Expiry / retest given on the CoA or label as month and year only: the GRN accepts MM-YYYY and stores the last day of that month (02-2028 → 29-02-2028); full dates as DD-MM-YYYY · owner instruction 27-11, built as the default · QA · confirm against the SOP for month-only dates; on a GRN line type 06-2028 as expiry and check the lot shows 30-06-2028
- Standing · M3 · Lot number format (material ML{YY}-{SEQ:5}; FG batch AP{YY}-{SEQ:4}; return original-R{n}) · labels and records · QA · format matches the SOP
- Standing · M3 · Minimum remaining shelf life at GRN (`purch.grn.min_shelf_life_pct`, default 0 = off) · not given · QA + Warehouse · set the percent in Settings
- Standing · M6 · Checker steps (which production steps need doer + checker beyond output/yield) · M6 list · QA + Production · list signed off before M6
- Standing · M6 · Line clearance owner (Production or QA signs) · not given · QA + Production · named in the batch record SOP
- Standing · M9 · Serialization / track-and-trace vendor (DRAP) · not chosen · QA + Management · vendor named and interface agreed

## QC
- 30-11-2026 · M5 · Lot date correction: own key `qc.lot.correct_dates` (QC Manager), e-signature APPROVED, supplier CoA attached to the lot's sample request, material lots only (FG dates from the batch), all three dates sent, a mistaken date may be cleared except on API lots, an already-reached corrected date is accepted, GRN shelf-life minimum not re-checked · smallest rule that matches "QC Manager correction of a data-entry error" · QC · as demo.qc_manager open QC → Lot disposition → a QUARANTINE lot, attach a CoA, correct the expiry, check the history row; try the same on an APPROVED lot and on an FG lot (refused)
- 27-11-2026 · M4 · Specs approved directly by a QC Manager with e-signature (not the approval matrix); approver ≠ drafter ≠ submitter; rejection → DRAFT with reason · simplest flow meeting "QC Manager approval" · QC · draft, submit and approve a spec in Specifications; try approving your own (refused)
- 27-11-2026 · M4 · Spec items: RM, PM, API, EXCIPIENT, BULK, FG; tests NUMERIC (min/max, negative allowed, 6 decimals) or TEXT (e.g. "Complies"); one assay and one water test per spec · covers pharmacopoeial monographs · QC · enter one real monograph (e.g. Paracetamol BP) and check every test fits
- 27-11-2026 · M4 · A lot cannot be sampled until its item has an APPROVED spec (SPEC_NOT_APPROVED) · results need limits · QC · confirm every QC-required item gets a spec before go-live
- 27-11-2026 · M4 · Expiry / retest "reached" = on or before the later of the movement date and today; a back-dated issue or dispatch of an expired lot is refused; reservations use today · owner said "past expiry", the day itself was not stated · QC + Warehouse · try to issue a lot on its expiry day (refused) and the day before (allowed)
- 27-11-2026 · M4 · Sample types TEST and RETENTION (= reserve); a sample movement is never reversed (correct a wrong quantity by stock adjustment) · a sample is consumed · QC + Warehouse · take a sample with a retention quantity and check both rows in the lot's ledger
- 27-11-2026 · M4 · Sampling: dated today, from one location, test quantity required, retention optional; the spec version is pinned at sampling; one result per test (re-test in task 4); numeric pass = min ≤ value ≤ max inclusive; text pass = the analyst's "complies"; results may still be entered on an FG lot after it went to HOLD · not stated · QC · run demo/M4.md steps 1–6
- 27-11-2026 · M4 · Review: one REVIEWED e-signature per sample covers all its unreviewed results; reviewer ≠ analyst of every result; a failed FG result puts the lot on HOLD at once (reason names the tests), a failed material result waits for the QC Manager's disposition · not stated · QC + QA · review a sample in Results review; enter a failing assay on an FG lot and check it is on HOLD
- 27-11-2026 · M4 · Disposition: approve needs every test with a reviewed, passing latest result and expiry not reached; the QC Manager who entered results does not decide the lot · architecture §4 conditions, rule 9 · QC · run demo/M4.md steps 8–10
- 27-11-2026 · M4 · Rejection without a failed test (owner change 27-11, 0038): also allowed before sampling (QUARANTINE → REJECTED, cancels the OPEN sample request); category + description (10–2000 characters, separate from the signature reason) required for every rejection no failed result supports, HOLD included, optional with a failed result; from UNDER_TEST all entered results reviewed first · owner gave the categories, not the states · QC · run demo/M4.md step 11; reject a passing lot without a category (refused)
- 27-11-2026 · M4 · Approval writes the latest assay / water onto the lot at 4 decimals; a lot whose retest date is reached needs the next retest date (after today, not after expiry) · lot holds 4 decimals; re-test path · QC · approve a lot with assay 99.12345 and check the lot shows 99.1235
- 27-11-2026 · M4 · Re-test: a new row repeating the test's latest result, with a reason, by any analyst; a passing result may be re-tested without an investigation, a failed one only after its OOS investigation is closed INVALIDATED (owner 27-11) · keeps 0039 for passes · QC · re-test a passing assay (allowed) and a failed one before its OOS is closed (refused)
- 27-11-2026 · M4 · OOS investigation details (0040): opened by the reviewer, also for a failed re-test; new key `qc.oos.close` for the QC Manager; closed with meaning APPROVED, reason = conclusion; causes LAB_ERROR / INSTRUMENT / SAMPLE_PREP / CALCULATION / OTHER; description required for INVALIDATED, optional for CONFIRMED; only the analyst of the failed result is barred; an open OOS blocks approval but not rejection · owner gave the flow, not these details · QC + QA · run demo/M4.md steps 5–9; confirm the cause list and that the reviewer may close
- 27-11-2026 · M4 · CoA: material lots only, one per QC approval, QC Manager e-signature, COA-{FY}-{SEQ:5}; layout as built; FG certificates at QA release (M7) · no CoA template given · QC · issue one in Certificates of analysis and compare the PDF with the current paper CoA
- 27-11-2026 · M4 · CoA re-issue (owner 27-11, 0040 details): new version of the same number, signed on the superseded version, reason printed; only the current version and only while its approval is the lot's latest disposition; file <number>-v<n>.pdf · owner gave the flow · QC · run demo/M4.md step 13; open both versions
- 30-11-2026 · M4 · Nightly job 00:30 PKT (0041): APPROVED → EXPIRED (expiry reached; expiry wins over retest), APPROVED → RETEST_DUE (retest reached; opens a RETEST sample request only when the lot has stock), RETEST_DUE → EXPIRED (cancels the open RETEST request); lots in QUARANTINE / UNDER_TEST / HOLD are not moved (they stay blocked at use) · plan said APPROVED → RETEST_DUE / EXPIRED, details not given · QC · put a test lot's retest date to yesterday on the dev DB, restart the API, check the lot is RETEST_DUE and appears in Sample queue as "Re-test due" · owner confirmed 30-11-2026: held statuses not moved; zero-stock lots RETEST_DUE without a sample request
- ~~30-11-2026 · M4 · OPEN QUESTION (not built): an EXPIRED lot has no next move in architecture §4, so expired stock cannot be rejected and destroyed through the system · not in the docs · QA / Warehouse · owner to state the move (e.g. EXPIRED → REJECTED by QC / QA, then destroy with QA witness)~~ answered by the owner 30-11-2026 (EXPIRED → REJECTED by QC / QA; recorded in decisions.md; built in 0042)
- 30-11-2026 · M4 · Expired lots (0042 details): description optional with category EXPIRED; category EXPIRED only once the expiry date is reached; the expiry date cannot be changed at all (not shortened either); QA rejects expired FG / return lots in QA → Expired lots · owner gave the flow, not these details · QC + QA · run demo/M4.md steps 14–17; try category EXPIRED on a lot not yet expired (refused)

## Production
- See Finance (conversion cost) and QA (checker steps, line clearance).

## Warehouse
- See QA (shelf-life %).

## Sales
- See QA (return limit per customer).

## Management
- 27-11-2026 · M4 · CoA header from settings company.name ("Albert Pharmaceuticals"), company.address, company.drap_licence_no (visible placeholders until set), company.logo (PNG / JPEG attached to the company, empty = none) · owner 27-11: placeholders now · Management · enter the legal name, plant address and DRAP licence number in Settings, upload the logo, issue a CoA and check the header
- Standing · M10 · Cloud region for staging and production (data residency) · hosting · Management · region chosen in writing
- Standing · M11 · Go-live date · plan UAT and data migration · Management · date agreed with Finance, QA and Production
