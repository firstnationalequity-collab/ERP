# Demo: bank reconciliation (FIN-02)

Run `pnpm db:migrate` (0108) and `pnpm db:seed` (key `fin.bank.lock` for the Finance Manager).
Bank accounts are the accounts with posting role BANK (today 1120). Amounts: + money in, − money out.

1. Post a customer receipt and a vendor payment dated last month (normal AR / AP screens) so the bank account has book lines.
2. **demo.accountant** → Finance → Bank reconciliation → choose 1120 → Import / enter statement lines. Paste, e.g.
   `05-11-2026,Receipt <receipt no. or bank reference>,,<amount>` and `20-11-2026,Bank charges,,-500` (or choose a CSV file).
3. Auto-match: the receipt line pairs with the receipt by amount + reference. Tick the remaining statement line and a book
   line of the same total → Match selected (button only active when the difference is 0.00). Undo a match: Undo + reason.
4. Unmatched only shows what is left on each side (e.g. the vendor payment not yet on the statement, the bank charge).
5. Monthly reconciliations → New month: last month, opening balance (first month only), statement closing balance.
6. Statement: balance per bank + deposits in transit − outstanding payments = adjusted bank; balance per books ± statement
   items not booked = adjusted book; Difference and any problems shown at the top.
7. Book the bank charge by journal voucher (Manual journals), match it, and the difference reaches 0.00.
8. **demo.finance_manager** opens the statement → Lock month (password, reason). Tag "Locked through" appears.

Must be refused:
- Statement lines, matching or reconciliations by anyone without `fin.bank.reconcile` (e.g. a Storekeeper) — FORBIDDEN.
- Matching lines whose totals differ (MATCH_AMOUNT_MISMATCH); a line already in a match (IN_USE).
- Locking by the Accountant (FORBIDDEN); locking while opening + lines ≠ closing or adjusted bank ≠ adjusted book
  (RECONCILIATION_NOT_BALANCED); locking before the previous month is locked, or before the month has ended.
- After the lock: a statement line, match, undo or void dated in that month, and any posting to the bank account dated
  in it, e.g. a receipt (RECONCILIATION_LOCKED).
- Changing or deleting a statement line in the database (RECORD_LOCKED; void it with a reason instead).
