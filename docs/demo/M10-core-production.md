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
