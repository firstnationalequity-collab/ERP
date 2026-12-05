# Demo: controlled-substance register (API-06)

Run `pnpm db:migrate` (0109) and `pnpm db:seed` (key `qa.controlled.manage` for the QA Manager).
An item is controlled when its "Controlled" flag is set (Masters → Items; after DRAFT only with a QA countersign).
Quotas are per calendar year in the item's base unit.

1. **demo.qa_manager** → QA → Controlled substances → Quotas → Record quota: a controlled API, this year, e.g. 100 kg,
   authority quota letter no. Change it later with Change (the audit trail keeps the old figure).
2. Quota report: Quota 100, Received 0, Open orders 0, Remaining 100. A controlled item without a quota shows
   "No quota: purchases refused".
3. **demo.purchase_officer** raises a PO for 80 kg from an approved source and submits it; **demo.purchase_manager**
   approves it. The report shows Open orders 80, Remaining 20.
4. A second PO for 30 kg → Submit is refused (CONTROLLED_QUOTA_EXCEEDED, the message gives quota, received, open
   orders and what is left). A PO for 20 kg submits.
5. **demo.storekeeper** receives the first PO (GRN 80 kg) and posts it. Report: Received 80, Open orders 20.
6. Register tab: choose the item and a period: per lot the opening, receipts (GRN), issues (sampling, issue to batch,
   adjustment, destruction, return) with running balance and who posted, and the closing balance; totals at the top.
   Choose a later From date: the receipt moves into the opening balance.

Must be refused:
- Recording or changing a quota by anyone but the QA Manager (FORBIDDEN; the database refuses it too).
- A quota for an item that is not flagged controlled (VALIDATION_FAILED).
- A PO for a controlled item with no quota for its year (CONTROLLED_QUOTA_MISSING), at submit or approval.
- A PO or GRN that would pass the remaining quota (CONTROLLED_QUOTA_EXCEEDED), also when the quota was cut while
  the PO waited for approval.
- The register or report for a user without stores / QA / purchasing view keys (e.g. a Production Operator).
