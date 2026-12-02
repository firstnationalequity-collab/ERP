# Albert Pharma ERP — agent rules (AGENTS.md, for the Codex agent)

CLAUDE.md and AGENTS.md must stay identical in rules; if one changes, update the other.
For Codex, the "Codex working rules" section below overrides the Workflow steps about committing to main, pushing to main and editing the progress/decision docs.

Production ERP for Albert Pharmaceuticals, a DRAP-regulated GMP plant (tablets, capsules, toll manufacturing) in Pakistan.
Real users, real money, real audits. Correctness beats speed. Never fake data, never stub a business rule.

## Read first, every session
1. `docs/progress.md`: the milestone table and the Handoff only. A new chat reads only this to learn where we are. History is in `docs/progress-log.md`; never read it whole, grep it when you need a past detail.
2. `docs/build-plan.md`: only the current milestone's section (tasks and "Done when" checks).
3. `docs/architecture.md`: the full design (rules, statuses, schema, posting rules, module specs). Read only the sections the task needs.
4. `docs/decisions.md`: choices made during the build. Grep for the topic.
5. `docs/roles.md`: roles and their permission keys (when touching permissions or roles).

Never `cat` or read a whole doc. Find the section with grep (e.g. `grep -n "^## " docs/architecture.md`), then read only those lines.

Work only on the current milestone. If something needed is missing from the docs, ask before inventing it.

## Stack
pnpm monorepo, TypeScript strict everywhere.
- Node 26 everywhere (`.nvmrc`, `engines`, Docker images on the same major).
- `apps/api`: Express 4, Drizzle ORM (query builder only), PostgreSQL 16, Zod, pg-boss, pino, Vitest + Supertest.
- Migrations: hand-written SQL in `apps/api/src/db/migrations` is the only migration source. The Drizzle schema is written to match it. No drizzle-kit.
- `apps/web`: React 18, Vite, Ant Design, TanStack Query, React Router, React Hook Form + Zod.
- `packages/shared`: Zod schemas, enums, permission keys — the single source used by API and web.

## Non-negotiable rules
1. Lot and batch status:
   - QC approves or rejects material lots (RM, PM, API, EXCIPIENT).
   - QA places and lifts HOLD, and releases, re-releases or rejects FG lots, batches and return lots. One exception: a failed QC result on an FG lot moves it to HOLD automatically (QC result key); QA then decides.
   - Warehouse Manager may only move a REJECTED lot to DESTROYED or RETURNED, with a QA witness e-signature.
   - Lots are created by the system in their starting status: lots are created in QUARANTINE, or APPROVED when the item does not require QC (item `qc_required`, at GRN); HOLD for return lots.
   - Expired lots are moved to REJECTED by QC (material) or QA (FG/return) before disposal. Once a lot is APPROVED or RELEASED its expiry is never changed; before that, only a QC Manager correction of a data-entry error (e-signature, reason, CoA attached) may change mfg/expiry/retest dates.
   - No other role, including CEO and admin, can change a lot or batch status.
2. Issue/reserve materials only from APPROVED lots; reserve and dispatch finished goods only from RELEASED FG lots. Check in the service AND in the DB.
3. No negative stock (CHECK constraint on `inv.stock_balances`).
4. Posted documents are immutable. Corrections are reversal documents. Never UPDATE/DELETE posted rows.
5. Every stock movement and invoice posts to the GL in the SAME transaction via `engines/posting`.
6. Audit trail is written by DB triggers on every business table. Never bypass or disable it.
7. Status changes only through explicit action endpoints using `core/transition` with an allowed-moves map; the map holds the permission key for each individual move, and every move writes `core.status_history`.
8. E-signature actions re-verify the password and store meaning + reason (`core/esign`).
9. Segregation of duties (creator ≠ approver ≠ receiver) lives in services and returns 403 with an error code.
10. Numbers: money amounts NUMERIC(18,2); quantities NUMERIC(18,4); unit prices and unit costs NUMERIC(18,6); exchange rates and UoM factors NUMERIC(18,6); percentages and assay NUMERIC(9,4). Use decimal.js in TS. Never JS floats for money, quantity or rates.
11. Closed fiscal periods reject postings.
12. Customer-owned (toll) stock: quantity only, zero value, no GL entry.

## Code layout
`routes` (validate + permission) → `service` (business rules, one transaction) → `repo` (queries only).
Modules talk to each other only through exported service functions — never another module's tables.
All stock changes go through `engines/inventory`. All journals go through `engines/posting`.
DB schemas per module: `core`, `master`, `inv`, `sales`, `purch`, `qc`, `prod`, `qa`, `fin`.

## Conventions
- REST under `/api/v1/<module>/<resource>`. Actions: `POST /:id/submit | /approve | /reject | /post | /reverse | /release`. Never change status with PATCH.
- Error shape `{ error: { code, message, details } }`; codes SCREAMING_SNAKE (`LOT_NOT_APPROVED`). Throw `AppError` from `core/errors`.
- HTTP: 400 validation, 401, 403 permission/segregation, 404, 409 state conflict, 422 business rule, 500 `FILE_INTEGRITY_FAILED` (a stored file no longer matches its checksum: never served).
- `Idempotency-Key` header on every posting action.
- `SELECT ... FOR UPDATE` on lots and balances inside posting transactions.
- Every table: `id BIGINT GENERATED ALWAYS AS IDENTITY`, `company_id` (FK `core.companies`), `created_at/by`, `updated_at/by` (FK `core.users`). Documents get `doc_no` from `core.number_series`. Seeds and jobs act as the SYSTEM user.
- `Idempotency-Key` is stored in `core.idempotency_keys` (24 h). The same key with a different request returns `DUPLICATE_REQUEST`.
- Password hashes live only in `core.user_credentials`, which has no audit trigger. A hash must never reach `audit_log`, logs or API responses.
- Role administration: nobody changes their own role assignments; a role holding an admin key never holds an action key; changes to roles holding a QA-controlled key (`qaControlled: true` in `permissions.ts`: every `qc.*` / `qa.*` action key and every key that approves a GMP record) need a QA Manager e-signature. The rule reads the flag, never the key prefix.
- Timestamps UTC in DB (`TIMESTAMPTZ`); display Asia/Karachi; dates DD-MM-YYYY; currency PKR.
- Permission keys only from `packages/shared/src/permissions.ts`.
- Status values only from `packages/shared/src/enums.ts`, mirrored by DB CHECK constraints.

## Workflow for every task
1. Read the milestone section in `docs/build-plan.md` and the matching parts of `docs/architecture.md`.
2. Hand-written SQL migration first (tables, constraints, triggers in `apps/api/src/db/migrations`), then the matching Drizzle schema.
3. Service with tests for every rule: the happy path AND each refusal.
4. Routes, then web pages.
5. `pnpm typecheck` and `pnpm test` must pass before you say "done".
6. Tick the finished task in the `docs/progress.md` Handoff and keep that file under 80 lines (move notes that are no longer open to `docs/progress-log.md`). Append one line per task to the end of `docs/progress-log.md` (`DD-MM-YYYY · milestone · what was finished · what is next`). Record any design choice in `docs/decisions.md`.
7. Commit and push after each task; CI must stay green.
8. Do one or two tasks per chat. When context gets long, finish the current task, update the Handoff and stop.
9. After a task that adds screens, update docs/demo/M<n>.md: a click-through script for the owner (demo user, steps, expected result, 3–5 things that must be refused), under 40 lines.
10. Continue without waiting unless a test fails, the docs don't cover something, or a rule would need to change.
11. Don't wait for owner answers. When a choice is needed, use your recommended answer, build it, and record it in `docs/verification-list.md` (one line each: date · milestone · what was decided · why · who must verify: Finance/QA/QC/Production/Warehouse/Sales/Management · how to verify). Also keep the "PENDING OWNER" row in decisions.md.
    Stop and ask only if: a non-negotiable rule would change; posted data or a key table structure would change in a way that is hard to migrate later; or a test/CI fails and you cannot fix it.
12. Codex branches: when asked to review a codex/* branch, read only its diff against main, check it against these rules and the task spec, run typecheck and tests, confirm no test/constraint/permission was weakened, renumber its migration if it clashes, then merge (no fast-forward), push, check CI, and record the Codex report's choices in decisions.md (PENDING OWNER) and the verification list, plus a Handoff and progress-log line. If anything fails, don't merge; list the fixes for Codex.

## Never
- Never add features outside the current milestone without asking.
- Never weaken a rule or delete a test to make tests pass. Fix the code or ask.
- Never commit secrets. Config comes from env vars validated in `apps/api/src/config/env.ts`.
- Never use `any`, `@ts-ignore`, or disable lint rules to get past an error.
- Never run destructive DB commands (drop, truncate, reset) against anything except the local/test database.
- Never record a decision as the owner's unless the owner stated it in this chat. If you must pick a default to keep moving, write it in decisions.md with 'Decided by: agent default — PENDING OWNER', list it in `docs/verification-list.md` (the Handoff's 'Open questions for the owner' points there), and tell me in your reply. Never cite a requirement, document or ID that does not exist in the repo.

## Codex working rules
- Always work on a new branch codex/<task-name> created from the latest main. Never commit or push to main. Never merge. Never force-push.
- Read AGENTS.md, then only the Handoff section of docs/progress.md, then only the doc sections your task needs (grep for them).
- Do only the task given. If the task needs something the spec and docs don't cover, choose the safest option, and list it in your report under "Choices made".
- Never delete, skip or weaken a test, a DB constraint, a trigger or a permission check. If a test fails because of your change, fix your code. If you believe the test itself is wrong, stop and report.
- Migrations: use the next free number after the highest in apps/api/src/db/migrations on main. Name it NNNN_codex_<task>.sql. The reviewer may renumber it.
- Do NOT edit docs/progress.md, docs/progress-log.md, docs/decisions.md or docs/verification-list.md. Put everything for those files in your report; the reviewer (Claude) records it at merge.
- You may edit docs/demo/*.md and docs/architecture.md only when the task says so.
- Before reporting: pnpm typecheck and pnpm test must pass. Push the branch.
- Report format (in this order): Branch and last commit; What was built; Files changed; Migration number; Tests added (count) and full test result; Choices made; Gaps or problems found; Anything the reviewer must check.

## Review and merge
Every codex/* branch is reviewed by Claude before it reaches main; nothing is live until merged.
