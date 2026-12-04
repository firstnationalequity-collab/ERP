# Demo: IPC results against limits (PRD-05)

Run `pnpm db:migrate` (0092). Use the M6 demo product and its production lines; sign in with `DEV_DEMO_PASSWORD`.

## IPC checks on the formula
1. **demo.production_manager** → Masters → Master formulas → New version of the demo product (DRAFT) → Stages. Expand "Granulation" → Add IPC check: LOD, unit %, upper limit 2. Add Hardness, unit kp, lower 4, upper 8. Save stages.
2. The formula's Stages table shows "LOD ≤ 2 %" and "Hardness 4–8 kp". Submit; **demo.qa_manager** approves (e-signature).

## Results at stage sign-off
3. **demo.planner** plans and releases a batch; the Storekeeper issues and a second operator verifies (M6 demo).
4. **demo.production_operator** → the batch → Stages → Sign stage on Granulation. The dialog asks for LOD and Hardness. Enter 2 and 4: both show "Within" (limits are inclusive). Sign (PERFORMED).
5. Expand the stage: both results with green tags.
6. On a second batch, enter LOD 2.5: the field shows "Out of limits" and a red alert asks for a deviation. **demo.production_manager** raises one in QA → Deviations (category PROCESS, this batch). Back in the dialog, pick it and sign.
7. The stage shows "IPC out of limits", the red LOD tag and the deviation number.

Must be refused:
- Signing without a result for every check (IPC_RESULTS_INCOMPLETE; the button stays disabled in the dialog).
- An out-of-limit result without a deviation (DEVIATION_REQUIRED), or with a deviation of another batch or one already under review / closed (DEVIATION_NOT_OPEN).
- A check with no limit, or a lower limit above the upper, in the Stages editor.
- Changing the IPC checks of an approved formula (RECORD_LOCKED; create a new version).
- A deviation named when every result is within limits.

# Demo: printed packaging reconciliation (PRD-06)

Run `pnpm db:migrate` (0098). Tolerance: setting `prod.packaging.tolerance_pct` (default 0 = exact; a `core.settings` row set by the administrator, no settings screen yet).
1. **demo.warehouse_manager** → Masters → Items → a label PM item → Printed on (after DRAFT a QA Manager countersigns).
2. Run a batch whose formula uses the label: issue 1000 labels, sign the stages, record the output; **demo.storekeeper** returns 30 unused labels (Dispensing → Return).
3. Production order → Printed packaging reconciliation shows issued 1000, returned 30. Reconcile: used 965, destroyed 5 → difference 0, within. Sign (PERFORMED).
4. The Supervisor verifies the output: the FG lot is created.

Must be refused:
- Verifying the output before the labels are reconciled, or after a later return made the reconciliation stale (PACKAGING_NOT_RECONCILED).
- Used 960 / destroyed 5 at 0 % without a deviation (DEVIATION_REQUIRED); a deviation of another batch or one under review (DEVIATION_NOT_OPEN).
- Marking an RM / FG item Printed; changing the flag of an active PM item without the QA countersign.
- Reconciling after the output is verified (RECORD_LOCKED).
