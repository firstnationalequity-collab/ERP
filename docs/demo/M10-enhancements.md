# M10 department enhancements

Use the demo users with `DEV_DEMO_PASSWORD` after applying the migrations and running `pnpm db:seed`.

## Procurement

1. As **demo.purchase_officer**, create a requisition for Production. Select an item with approved stock and an open PO. Compare the available stock and the unreceived PO quantity with the quantities in the editor. Save the requisition and check the saved quantities.
2. Submit the requisition. As **demo.production_manager**, open My approvals, review the department and line quantities, and approve with your e-signature. Return as **demo.purchase_officer** and verify that Order lines is now available.
3. As **demo.finance_manager**, open a posted GRN, expand its Financial impact, and follow the journal link. Check the account, debit, credit and cost centre. On a production order, expand one issue or output to check the voucher for that posting.

## Refusals to verify

- A requisition needs a valid department, and its lines cannot be ordered while approval is pending.
- The creator and a user outside the department’s approval rule cannot approve the requisition.
- A user without Finance view access cannot load a voucher from a source document.
