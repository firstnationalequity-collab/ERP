# Demo: letters of credit (PRC-05)

Run `pnpm db:migrate` (0090) and `pnpm db:seed` (accounts 1250 / 1260 / 6500, posting rules, number series LOC). Use an import vendor with a USD PO, a posted GRN and a posted vendor invoice (M3 demo).

## Letter of credit
1. **demo.accountant** → Procurement → Letters of credit → New LC: bank LC number, bank, the import vendor, its USD PO, USD 10,000, issue / expiry dates → Save draft → Mark open. Status OPEN, terms locked.
2. Post bank advice → Margin deposit, PKR 100,000, advice no. Expected: journal Dr 1250 LC margin deposits / Cr Bank; "Margin held" 100,000.
3. Post bank advice → Bank charges, PKR 5,000. Expected: Dr 6500 LC bank charges / Cr Bank.
4. Post bank advice → Retirement, amount 285,000, from the margin 100,000, bill retired USD 1,000. Expected: Dr 1260 LC retirement clearing 285,000 / Cr 1250 100,000 / Cr Bank 185,000; "Retired, not settled" 285,000.
5. **demo.ap_officer** → Vendor payments → Draft: the vendor, pick the LC, allocate the invoice, PKR paid 285,000 → Submit; CFO, Director, Managing Director approve; post. Expected: the payment journal credits 1260 (not the bank); the LC shows open 0.
6. **demo.accountant** → Close LC. Expected CLOSED (margin 0, everything settled).
7. Landed costs → a charge on the PO's GRN → pick the LC. The charge drawer shows the LC number.

## Reversal
8. On a second OPEN LC, post bank charges, then **demo.finance_manager** → Reverse (e-signature, reason). Expected: posting REVERSED, mirror journal dated today.

Must be refused:
- A retirement taking more from the margin than is held (LC_MARGIN_INSUFFICIENT); bills retired above the LC amount (LC_AMOUNT_EXCEEDED).
- A payment through the LC above its retired-not-settled amount (LC_RETIREMENT_EXCEEDED, at posting); an LC of another vendor or currency (LC_MISMATCH).
- Closing an LC with margin held or a retirement not settled (LC_NOT_SETTLED); posting on a DRAFT or CLOSED LC; editing an OPEN LC.
- Reversing the margin deposit after a retirement used it; the Accountant reversing (no `fin.lc.reverse`).
- A landed cost naming an LC of another PO (LC_MISMATCH).

# Demo: fixed assets (FIN-06)

Run `pnpm db:migrate` (0091) and `pnpm db:seed` (categories PLANT / BUILDING / FURNITURE / VEHICLE / IT, accounts 1410–1451, 2140, 4400, 6600, 6610, number series FA).
1. **demo.accountant** → Finance → Fixed assets → Register asset: Tablet press, PLANT, cost 120,000, in service in July → Save → Capitalise (a July date). Expected ACTIVE; journal Dr 1410 / Cr 2140 120,000.
2. Register a van (VEHICLE) brought in with history: cost 1,000,000, accumulated brought in 200,000, depreciate from August → Capitalise. Journal Dr 1440 1,000,000 / Cr 1441 200,000 / Cr 2140 800,000.
3. Depreciation runs → October → Run. Expected 43,337.03 (press 4 × 1,000; van 13,333.33 + 13,111.11 + 12,892.59), one journal on 31-10. Run October again: the same run, nothing new.
4. **demo.finance_manager** → Reverse the latest run (e-signature); run it again as the Accountant.
5. **demo.finance_manager** → the press → Dispose (date after the last month run, proceeds 110,000, e-signature). Expected loss 6,000: Dr 1411 4,000, Dr Bank 110,000, Dr 6610 6,000 / Cr 1410 120,000.
6. Finance → Reports → Fixed asset register (as of) and Depreciation schedule (posted, then projected) → Export Excel. Balance sheet: "Fixed assets by category" rows.

Must be refused:
- A run for a month before the latest run (RUN_OUT_OF_ORDER) or for a period not ended yet; reversing a run that is not the latest.
- Disposing in a month already depreciated (DEPRECIATED_PAST_DISPOSAL); the Accountant disposing or reversing.
- Editing a capitalised asset; changing the rate of a category that has capitalised assets (IN_USE).
- Residual value plus accumulated brought in above the cost; two categories sharing a cost account.
