# M10 department enhancements

Use the demo users with `DEV_DEMO_PASSWORD` after applying the migrations and running `pnpm db:seed`.

## Procurement

1. As **demo.purchase_officer**, create a requisition for Production. Select an item with approved stock and an open PO. Compare the available stock and the unreceived PO quantity with the quantities in the editor. Save the requisition and check the saved quantities.
2. Submit the requisition. As **demo.production_manager**, open My approvals, review the department and line quantities, and approve with your e-signature. Return as **demo.purchase_officer** and verify that Order lines is now available.
3. As **demo.finance_manager**, open a posted GRN, expand its Financial impact, and follow the journal link. Check the account, debit, credit and cost centre. On a production order, expand one issue or output to check the voucher for that posting.
4. As **demo.gate_officer**, open Procurement → Inward gate passes. Find an approved PO, enter the vehicle, driver, delivery challan and package count, and save. Check the IGP number and time in.
5. As **demo.storekeeper**, scan the IGP number in a new GRN. Confirm the PO and vendor, then enter quantities and post as usual. As **demo.purchase_manager**, follow the dashboard gate-pass tile to arrivals older than the configured limit with no GRN.
6. Order part of an approved requisition line on one PO, then order the balance on another. For an excess, sign the additional quantity and reason as **demo.purchase_manager** before creating or editing the PO. Cancel an unreceived PO and confirm its quantity becomes available again.
7. As **demo.finance_manager**, open Document tracking. Trace a procurement line through payment and a sales order through receipt. Filter by dates, document or status. Dispatch a delivery without posting its invoice and confirm the open quantity under Dispatched but not invoiced. Export the filtered rows to Excel.
8. As **demo.sales_executive**, maintain Contacts on a customer and choose its primary contact. Dispatch a new delivery and check the contact on the delivery note. As **demo.qa_manager**, view a recall and check the current primary contact. As **demo.purchase_officer**, add or edit a vendor’s contacts.
9. As **demo.admin**, set the inventory alert horizons. As **demo.warehouse_manager**, open Dashboard and compare the expiry and slow-moving counts with the lists. Check that only stock with a positive balance appears in the slow-moving list.
10. As **demo.purchase_officer**, record the vendor proforma against an import PO. Record B/L, vessel and ETD/ETA, then arrival, GD, customs agent and clearance. A local PO and a clearance before customs filing are refused.
11. As **demo.warehouse_manager**, dispatch a picked delivery with vehicle, driver and transporter. Upload the signed copy under Proof of delivery. Verify that the issued delivery note remains available. Dispatch without transport details and proof attached before dispatch are refused.

12. As **demo.sales_executive**, record a customer enquiry with strength, pack and quantity. Choose Create quotation, fill in the price and cost sheet, and save. The enquiry links to the draft. A cancelled or converted enquiry cannot create another quotation.

13. As **demo.warehouse_manager**, record a storage zone and temperature and humidity limits on a location and item. As **demo.storekeeper**, receive a GRN into that location and verify the warning appears for a different zone or unsuitable range, and clears for a compatible location. Editing an active GMP item's limits needs the QA countersign.

14. As **demo.admin**, configure `purch.rfq.min_value` with a PKR amount, for example `{"amount":"100000"}`. As **demo.purchase_officer**, create an RFQ from an approved requisition and download the request for each vendor. Record offers and compare unit prices, total PKR and dates. Select an offer to create its PO. Above the threshold, three quotes are required unless **demo.purchase_manager** approves a reason in My approvals.

15. Open each department's reports and filter the dates. Check PR lead time and vendor deliveries against a PO and GRN. In Sales, compare open balances and OTIF with partial and completed deliveries. In Production, compare a planned batch with its verified output. As **demo.finance_manager**, reconcile margin, sales tax and withholding to posted journals, then export the reports to Excel.

16. As **demo.finance_manager**, open Finance → Requisition budgets and set PKR 1,000 for Procurement on the spares account in the current period. As **demo.purchase_officer**, raise a Procurement requisition of 50 spares at 10 PKR: the drawer shows only "Within budget" (no figures). As demo.finance_manager, open it: budget 1,000, this requisition 500, remaining 500. Submit it; only the Purchase Manager step appears, and demo.purchase_manager now sees the figures. Raise a second one of 60 at 10: the officer sees "Over budget", Finance sees −100 in red. Submit it; My approvals shows the Purchase Manager step, then a Finance Manager step. Reject it: the requisition is DRAFT again without the OVER BUDGET tag, and the budget screen shows the 600 freed.

## Refusals to verify

- A requisition needs a valid department, and its lines cannot be ordered while approval is pending.
- The creator and a user outside the department’s approval rule cannot approve the requisition.
- A user without Finance view access cannot load a voucher from a source document.
- A GRN needs an inward gate pass and can only receive lines from that pass’s PO within the existing quantity tolerance.
- Procurement cannot order beyond the remaining requisition quantity without signed excess or create a standalone PO unless it is non-GMP, the exception is enabled, and a reason is supplied.
- A user without `fin.budget.manage` cannot set or change a budget, and nobody can change a budget's period, department or account or set one in a closed period.
- A requisition with an unpriced line on a budgeted account cannot be submitted, and an over-budget one cannot become approved without the Finance Manager.
- A requester, another buyer or another department's manager cannot see a requisition's budget figures; Finance and its approvers can.
