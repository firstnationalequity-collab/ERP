-- 0106 (PRC-04, owner 2026-12-04): budget check on purchase requisitions.
--
-- Finance (Finance Manager, fin.budget.manage) keeps a budget per requesting department, GL account and fiscal period
-- (fin.budgets). A requisition line is valued at qty × estimated unit cost (est_unit_cost, NUMERIC(18,6): entered by the
-- requester, else the latest received lot cost) and charged to the account of its item category (the inventory control
-- account map of 0074, filled here by the database). The period is the fiscal period holding the requisition date.
-- Committed = the estimated value of the department's other requisitions in that period and account that are
-- PENDING_APPROVAL, SUBMITTED or CONVERTED. Remaining = budget − committed.
-- At submission the requisition is over budget when, for any budgeted account, committed + this requisition > budget.
-- Then a Finance approval step (rule set PURCHASE_REQUISITION_OVER_BUDGET, Finance Manager) joins the department
-- approval; over_budget is fixed on the requisition at submission. An account / department / period without a budget is
-- not budget-controlled. A line of a budgeted account must carry an estimated cost. The budget rows are locked during
-- submission, so two requisitions cannot both use the last of a budget. Service (requisitions.service.ts) and DB.

-- ---------------------------------------------------------------- budgets
CREATE TABLE fin.budgets (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id       BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  fiscal_period_id BIGINT        NOT NULL REFERENCES core.fiscal_periods (id) ON DELETE RESTRICT,
  department       TEXT          NOT NULL CHECK (department IN ('Procurement','Production','Warehouse','Finance','Sales','QC','QA')),
  account_id       BIGINT        NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  amount           NUMERIC(18,2) NOT NULL CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
  notes            TEXT          CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, fiscal_period_id, department, account_id)
);
CREATE INDEX budgets_account_idx ON fin.budgets (account_id);
SELECT core.enable_audit('fin.budgets');
SELECT core.enable_touch('fin.budgets');
SELECT core.forbid_delete('fin.budgets');

CREATE FUNCTION fin.guard_budgets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'fin.budget.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: budgets are kept by Finance (fin.budget.manage)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.company_id, NEW.fiscal_period_id, NEW.department, NEW.account_id)
       IS DISTINCT FROM (OLD.company_id, OLD.fiscal_period_id, OLD.department, OLD.account_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a budget keeps its period, department and account; change its amount' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT FROM core.fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.company_id = NEW.company_id AND p.status = 'OPEN') THEN
    RAISE EXCEPTION 'PERIOD_CLOSED: budgets are set only for an open fiscal period of the company' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT FROM fin.accounts a WHERE a.id = NEW.account_id AND a.company_id = NEW.company_id AND a.is_active AND a.is_postable) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a budget needs an active postable account of the company' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_budgets BEFORE INSERT OR UPDATE ON fin.budgets FOR EACH ROW EXECUTE FUNCTION fin.guard_budgets();

-- ---------------------------------------------------------------- requisition lines: cost estimate and budget account
ALTER TABLE purch.pr_lines
  ADD COLUMN est_unit_cost NUMERIC(18,6) CHECK (est_unit_cost >= 0 AND est_unit_cost <> 'NaN'::numeric),
  ADD COLUMN budget_account_id BIGINT REFERENCES fin.accounts (id) ON DELETE RESTRICT;
ALTER TABLE purch.purchase_requisitions ADD COLUMN over_budget BOOLEAN;

-- The budget account is the item category's inventory account at the time the line is written (never typed in).
CREATE FUNCTION purch.set_pr_line_budget_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.budget_account_id := (SELECT fin.inventory_account_of(i.company_id, i.category_id) FROM master.items i WHERE i.id = NEW.item_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER set_pr_line_budget_account BEFORE INSERT OR UPDATE OF item_id, budget_account_id ON purch.pr_lines
  FOR EACH ROW EXECUTE FUNCTION purch.set_pr_line_budget_account();

-- Per budget account of a requisition: the budget of its department and period (NULL = not budgeted), what the
-- department's other in-force requisitions have committed, what this one requests, and its lines without a cost.
CREATE FUNCTION purch.requisition_budget(p_pr BIGINT)
RETURNS TABLE (account_id BIGINT, budget_id BIGINT, period_id BIGINT, budget NUMERIC, committed NUMERIC, requested NUMERIC, unpriced BIGINT)
LANGUAGE sql STABLE AS $$
  WITH pr AS (
    SELECT r.id, r.company_id, r.department, p.id AS period_id, p.start_date, p.end_date
      FROM purch.purchase_requisitions r
      LEFT JOIN core.fiscal_periods p ON p.company_id = r.company_id AND r.pr_date BETWEEN p.start_date AND p.end_date
     WHERE r.id = p_pr
  ), mine AS (
    SELECT l.budget_account_id AS account_id, coalesce(sum(round(l.qty * l.est_unit_cost, 2)), 0) AS requested,
           count(*) FILTER (WHERE l.est_unit_cost IS NULL) AS unpriced
      FROM purch.pr_lines l WHERE l.pr_id = p_pr AND l.budget_account_id IS NOT NULL
     GROUP BY l.budget_account_id
  )
  SELECT m.account_id, b.id, pr.period_id, b.amount,
         coalesce((SELECT sum(round(l.qty * l.est_unit_cost, 2))
                     FROM purch.pr_lines l JOIN purch.purchase_requisitions o ON o.id = l.pr_id
                    WHERE o.company_id = pr.company_id AND o.id <> pr.id AND o.department = pr.department
                      AND l.budget_account_id = m.account_id
                      AND o.status IN ('PENDING_APPROVAL', 'SUBMITTED', 'CONVERTED')
                      AND o.pr_date BETWEEN pr.start_date AND pr.end_date), 0),
         m.requested, m.unpriced
    FROM mine m CROSS JOIN pr
    LEFT JOIN fin.budgets b ON b.company_id = pr.company_id AND b.fiscal_period_id = pr.period_id
                           AND b.department = pr.department AND b.account_id = m.account_id;
$$;

-- What the department's in-force requisitions have committed against one budget (Finance -> Budgets).
CREATE FUNCTION fin.budget_committed(p_budget BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(round(l.qty * l.est_unit_cost, 2)), 0)
    FROM fin.budgets b
    JOIN core.fiscal_periods p ON p.id = b.fiscal_period_id
    JOIN purch.purchase_requisitions r ON r.company_id = b.company_id AND r.department = b.department
     AND r.pr_date BETWEEN p.start_date AND p.end_date AND r.status IN ('PENDING_APPROVAL', 'SUBMITTED', 'CONVERTED')
    JOIN purch.pr_lines l ON l.pr_id = r.id AND l.budget_account_id = b.account_id
   WHERE b.id = p_budget;
$$;

-- ---------------------------------------------------------------- the requisition guard (0095) with the budget step
CREATE OR REPLACE FUNCTION purch.guard_purchase_requisitions() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  approval_status TEXT;
  pr_approval_id BIGINT;
  is_over BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a requisition starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status <> 'DRAFT'
     AND (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: requisition % is % and can no longer be edited', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status IN ('DRAFT', 'PENDING_APPROVAL') AND (TG_OP = 'INSERT' OR NEW.department IS DISTINCT FROM OLD.department OR NEW.status = 'PENDING_APPROVAL')
     AND (NEW.department IS NULL OR NEW.department NOT IN ('Procurement','Production','Warehouse','Finance','Sales','QC','QA')) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: select a requesting department' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' OR OLD.status = 'PENDING_APPROVAL' THEN
    SELECT a.id, a.status INTO pr_approval_id, approval_status
    FROM core.approvals a
    WHERE a.company_id = NEW.company_id AND a.doc_type = 'PURCHASE_REQUISITION'
      AND a.doc_table = 'purch.purchase_requisitions' AND a.doc_id = NEW.id::text
    ORDER BY a.id DESC LIMIT 1;
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' THEN
    IF OLD.status <> 'DRAFT' OR approval_status IS DISTINCT FROM 'PENDING'
       OR NOT EXISTS (SELECT 1 FROM purch.pr_lines WHERE pr_id = NEW.id)
       OR NOT EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id = pr_approval_id)
       OR EXISTS (
         SELECT 1 FROM core.approval_steps s LEFT JOIN core.approval_rules r ON r.id = s.rule_id
         WHERE s.approval_id = pr_approval_id AND
           r.doc_type IS DISTINCT FROM 'PURCHASE_REQUISITION_' || upper(NEW.department) AND
           r.doc_type IS DISTINCT FROM 'PURCHASE_REQUISITION_OVER_BUDGET'
       ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a requisition needs a pending approval for its department' USING ERRCODE = 'P0001';
    END IF;
    -- PRC-04: lock the budgets this requisition draws on, then check the cost estimates and the Finance step.
    PERFORM 1 FROM fin.budgets b
      WHERE b.id IN (SELECT x.budget_id FROM purch.requisition_budget(NEW.id) x WHERE x.budget_id IS NOT NULL)
      ORDER BY b.id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM purch.requisition_budget(NEW.id) x WHERE x.budget_id IS NOT NULL AND x.unpriced > 0) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: requisition % has a line of a budgeted account without an estimated unit cost', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    SELECT EXISTS (SELECT 1 FROM purch.requisition_budget(NEW.id) x
                    WHERE x.budget_id IS NOT NULL AND x.committed + x.requested > x.budget) INTO is_over;
    IF NEW.over_budget IS DISTINCT FROM is_over THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: requisition % must be submitted with its budget result (over budget: %)', NEW.doc_no, CASE WHEN is_over THEN 'true' ELSE 'false' END USING ERRCODE = 'P0001';
    END IF;
    IF is_over AND NOT EXISTS (
         SELECT 1 FROM core.approval_steps s
          WHERE s.approval_id = pr_approval_id AND s.role_id IN (
            SELECT r.role_id FROM core.approval_rules r
             WHERE r.company_id = NEW.company_id AND r.doc_type = 'PURCHASE_REQUISITION_OVER_BUDGET' AND r.is_active)) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an over-budget requisition needs the Finance approval step' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'PENDING_APPROVAL' AND (
      (NEW.status = 'SUBMITTED' AND (approval_status IS DISTINCT FROM 'APPROVED' OR EXISTS (
        SELECT 1 FROM core.approval_steps s WHERE s.approval_id = pr_approval_id
        AND s.acted_by = NEW.created_by
      ))) OR
      (NEW.status = 'DRAFT' AND approval_status IS DISTINCT FROM 'REJECTED') OR
      (NEW.status = 'CANCELLED' AND approval_status IS DISTINCT FROM 'CANCELLED') OR
      NEW.status NOT IN ('SUBMITTED','DRAFT','CANCELLED')
    ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a requisition must follow its department approval decision' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'SUBMITTED' AND OLD.status NOT IN ('PENDING_APPROVAL', 'CONVERTED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a requisition cannot bypass department approval' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'SUBMITTED' AND OLD.status = 'CONVERTED'
     AND NOT EXISTS (SELECT 1 FROM purch.pr_lines l
                      WHERE l.pr_id = NEW.id AND purch.committed_pr_qty(l.id) < l.qty) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: requisition % has every line on a purchase order; it stays CONVERTED', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CONVERTED'
     AND (OLD.status <> 'SUBMITTED' OR EXISTS (SELECT 1 FROM purch.pr_lines l
                  WHERE l.pr_id = NEW.id AND purch.committed_pr_qty(l.id) < l.qty)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: requisition % must be orderable and have every line on a purchase order', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
