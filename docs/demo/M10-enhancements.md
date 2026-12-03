# M10 department enhancements

Use the demo users with `DEV_DEMO_PASSWORD` after applying the migrations and running `pnpm db:seed`.

## Procurement

1. As **demo.purchase_officer**, create a requisition for Production. Select an item with approved stock and an open PO. Compare the available stock and the unreceived PO quantity with the quantities in the editor. Save the requisition and check the saved quantities.
2. Submit the requisition. As **demo.production_manager**, open My approvals, review the department and line quantities, and approve with your e-signature. Return as **demo.purchase_officer** and verify that Order lines is now available.

## Refusals to verify

- A requisition needs a valid department, and its lines cannot be ordered while approval is pending.
- The creator and a user outside the department’s approval rule cannot approve the requisition.
