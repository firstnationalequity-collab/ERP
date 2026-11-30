-- 0048 · M5 task 3b · Quotation cost sheet from the formula, and a Finance Manager step for a price below cost.
-- (Owner request 30-11-2026; details are agent defaults, PENDING OWNER: docs/decisions.md 30-11-2026,
--  docs/verification-list.md Sales / Finance.)
--
--   1. Formula cost. RM and PM per 1,000 of the line's unit are pre-filled from the product's APPROVED master
--      formula × each material's latest posted receipt unit cost (engines/costing, read-only). Sales may override.
--      Each line keeps, per bucket, the source (FORMULA_COST / MANUAL) and the computed value next to the amount
--      used; a FORMULA_COST amount equals the computed value. A computed value is NULL when it could not be
--      computed (no approved formula, a material without a receipt cost, a unit with no conversion, a currency
--      other than PKR); cost_gaps lists why, so the line is marked.
--   2. Below cost. A line whose quoted price is below its cost-sheet cost (RM + PM + conversion + overhead, per
--      1,000) adds the QUOTATION_BELOW_COST approval step (Finance Manager) after the discount band's steps,
--      whatever the band. The DB refuses APPROVED without an approved step by a role of that rule.

ALTER TABLE sales.quotation_lines
  ADD COLUMN rm_cost_source  TEXT          NOT NULL DEFAULT 'MANUAL' CHECK (rm_cost_source IN ('FORMULA_COST', 'MANUAL')),
  ADD COLUMN rm_formula_cost NUMERIC(18,2) CHECK (rm_formula_cost >= 0),
  ADD COLUMN pm_cost_source  TEXT          NOT NULL DEFAULT 'MANUAL' CHECK (pm_cost_source IN ('FORMULA_COST', 'MANUAL')),
  ADD COLUMN pm_formula_cost NUMERIC(18,2) CHECK (pm_formula_cost >= 0),
  -- The formula version the computed values came from.
  ADD COLUMN formula_id      BIGINT        REFERENCES master.master_formulas (id) ON DELETE RESTRICT,
  -- Why a computed value is missing: [{ code, bucket?, itemId?, itemCode? }].
  ADD COLUMN cost_gaps       JSONB         NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(cost_gaps) = 'array'),
  ADD COLUMN below_cost      BOOLEAN       GENERATED ALWAYS AS (unit_price * 1000 < rm_cost + pm_cost + conversion_cost + overhead_cost) STORED,
  ADD CONSTRAINT quotation_line_rm_formula CHECK (rm_cost_source = 'MANUAL' OR (rm_formula_cost IS NOT NULL AND rm_cost = rm_formula_cost)),
  ADD CONSTRAINT quotation_line_pm_formula CHECK (pm_cost_source = 'MANUAL' OR (pm_formula_cost IS NOT NULL AND pm_cost = pm_formula_cost)),
  ADD CONSTRAINT quotation_line_formula_values CHECK (formula_id IS NOT NULL OR (rm_formula_cost IS NULL AND pm_formula_cost IS NULL));

-- True when the quotation has no line below cost, or its latest approval was APPROVED with an approved step by a
-- role of the QUOTATION_BELOW_COST rule (any version of the rule: it may have changed since the approval started).
CREATE FUNCTION sales.below_cost_approved(p_quotation BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM sales.quotation_lines WHERE quotation_id = p_quotation AND below_cost)
      OR EXISTS (
           SELECT 1
             FROM core.approvals a
             JOIN core.approval_steps s ON s.approval_id = a.id
            WHERE a.doc_table = 'sales.quotations' AND a.doc_id = p_quotation::text AND a.status = 'APPROVED'
              AND s.status = 'APPROVED'
              AND s.role_id IN (SELECT r.role_id FROM core.approval_rules r
                                 WHERE r.doc_type = 'QUOTATION_BELOW_COST' AND r.company_id = a.company_id)
              AND a.id = (SELECT max(a2.id) FROM core.approvals a2
                           WHERE a2.doc_table = 'sales.quotations' AND a2.doc_id = p_quotation::text));
$$;

-- guard_quotations (0047) with one addition in the APPROVED branch: sales.below_cost_approved.
CREATE OR REPLACE FUNCTION sales.guard_quotations() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prev        sales.quotations%ROWTYPE;
  lines_total NUMERIC(18,2);
  max_disc    NUMERIC(9,4);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.submitted_by IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a quotation starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    PERFORM sales.assert_customer_active(NEW.customer_id);
    IF NEW.supersedes_id IS NOT NULL THEN
      SELECT * INTO prev FROM sales.quotations WHERE id = NEW.supersedes_id;
      IF prev.status NOT IN ('APPROVED', 'SENT') OR prev.doc_no <> NEW.doc_no OR prev.version + 1 <> NEW.version
         OR prev.customer_id <> NEW.customer_id OR prev.currency <> NEW.currency THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: a new version follows an APPROVED or SENT quotation (same number, customer and currency, next version)'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Approved = locked: after DRAFT only the status moves.
  IF OLD.status <> 'DRAFT'
     AND (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: quotation % v% is % and can no longer be edited; revise it for a new version', OLD.doc_no, OLD.version, OLD.status
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.doc_no <> OLD.doc_no OR NEW.version <> OLD.version OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id
     OR NEW.customer_id <> OLD.customer_id AND OLD.supersedes_id IS NOT NULL
     OR NEW.currency <> OLD.currency AND OLD.supersedes_id IS NOT NULL THEN
    RAISE EXCEPTION 'RECORD_LOCKED: quotation % keeps its number, version, customer and currency', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.customer_id <> OLD.customer_id THEN
    PERFORM sales.assert_customer_active(NEW.customer_id);
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    -- A replaced version moves no more.
    IF EXISTS (SELECT 1 FROM sales.quotations WHERE supersedes_id = NEW.id) THEN
      RAISE EXCEPTION 'QUOTATION_SUPERSEDED: quotation % v% has a newer version', OLD.doc_no, OLD.version USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status = 'PENDING_APPROVAL' THEN
      IF OLD.status <> 'DRAFT' OR NEW.submitted_by IS DISTINCT FROM core.current_user_id() THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: quotation % is submitted from DRAFT by the submitter', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      IF NEW.quotation_date <> core.today() THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: quotation % is dated the day it is submitted (%)', OLD.doc_no, core.today() USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_customer_active(NEW.customer_id);
      IF NOT EXISTS (SELECT 1 FROM sales.quotation_lines WHERE quotation_id = NEW.id) THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: quotation % has no lines', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      SELECT coalesce(sum(line_amount), 0), coalesce(max(discount_percent), 0) INTO lines_total, max_disc
        FROM sales.quotation_lines WHERE quotation_id = NEW.id;
      IF lines_total <> NEW.total_amount OR max_disc <> NEW.max_discount_percent THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: quotation % total / largest discount do not match its lines', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_quotation_within_mrp(NEW.id);
    ELSIF NEW.status = 'APPROVED' THEN
      IF OLD.status <> 'PENDING_APPROVAL' OR NOT EXISTS (
           SELECT 1 FROM core.approvals a WHERE a.doc_table = 'sales.quotations' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED')
         OR EXISTS (
           SELECT 1 FROM core.approvals a JOIN core.approval_steps s ON s.approval_id = a.id
            WHERE a.doc_table = 'sales.quotations' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
              AND s.acted_by IN (NEW.created_by, NEW.submitted_by)) THEN
        RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: quotation % is APPROVED only through its approval, by someone other than its creator and submitter',
          OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      IF NOT sales.below_cost_approved(NEW.id) THEN
        RAISE EXCEPTION 'BELOW_COST_APPROVAL_REQUIRED: quotation % has a line priced below its cost sheet; the QUOTATION_BELOW_COST step (Finance Manager) must approve it',
          OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_customer_active(NEW.customer_id);
      PERFORM sales.assert_quotation_within_mrp(NEW.id);
    ELSIF NEW.status = 'DRAFT' AND OLD.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: quotation % returns to DRAFT only when its approval is rejected', OLD.doc_no USING ERRCODE = 'P0001';
    ELSIF NEW.status = 'SENT' AND OLD.status <> 'APPROVED'
       OR NEW.status = 'ACCEPTED' AND OLD.status <> 'SENT'
       OR NEW.status = 'LOST' AND OLD.status NOT IN ('APPROVED', 'SENT') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: quotation % cannot move from % to %', OLD.doc_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status IN ('APPROVED', 'SENT', 'ACCEPTED') AND NEW.valid_until < core.today() THEN
      RAISE EXCEPTION 'QUOTATION_EXPIRED: quotation % was valid until %', OLD.doc_no, NEW.valid_until USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- The latest receipt of an item (engines/inventory latestReceiptCosts).
CREATE INDEX stock_movements_receipt_idx ON inv.stock_movements (lot_id, movement_date DESC, id DESC)
  WHERE movement_type = 'RECEIPT' AND reversal_of IS NULL;
