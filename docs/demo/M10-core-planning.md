# Demo: planning / MRP (PLN-01, 03, 04)

Run `pnpm db:migrate` (0107) and `pnpm db:seed` (key `prod.plan.manage` and `purch.pr.manage` for the Planner, series MRP_PLAN).
Lead time: setting `prod.mrp.lead_days` (default 14 days).

1. **demo.sales_executive** confirms a sales order for an own product (e.g. 3,000 tablets, requested delivery in two weeks).
2. **demo.planner** → Production → Planning (MRP) → Forecasts → Set forecast: same product, next month (YYYY-MM-01), 5,000.
3. Plans → Months ahead 3 → Generate plan. Finished goods shows Orders, Forecast, Demand (per month the larger of the two),
   Released, In QC, Open batches, Net, Batches (n × batch output), Needed by and Start (needed by − 14 days, not before today).
4. Materials shows per material Need, Approved, Quarantine, Open PO, Open PR, Customer stock (toll lines), Shortfall in red and
   its Needed-by date. Compare with the stock, PO and requisition screens.
5. Choose department Production → Create draft requisition: a DRAFT PR for the own shortfalls (required-by = earliest
   needed-by). Procurement → Requisitions shows it; the Planner submits it into the normal department approval.
6. Create planned batches: PLANNED production orders (batch numbers listed on the plan line); they are released as usual.
7. Generate plan again: the new batches appear as Open batches and the requisition as Open PR; the shortfalls are gone.

Must be refused:
- Forecast or plan by anyone without `prod.plan.manage` (e.g. a Production Operator) — FORBIDDEN.
- A forecast for a past month (VALIDATION_FAILED; the database refuses it too).
- A second requisition or a second set of batches from the same plan (PLAN_ALREADY_ACTIONED).
- Acting on a plan generated on an earlier day (INVALID_TRANSITION: generate a new plan).
- Changing a stored plan line (RECORD_LOCKED in the database).
