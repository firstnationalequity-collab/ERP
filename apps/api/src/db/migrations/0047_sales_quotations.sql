-- 0047 · M5 task 3 · Quotations with a cost sheet, discount approval and versions.
-- (architecture §3 approval matrix "Quotation discount", §4 "Quotation", §7.4; build-plan M5; details are agent
--  defaults, PENDING OWNER: docs/decisions.md 30-11-2026, docs/verification-list.md Sales / Finance.)
--
--   Status: DRAFT → PENDING_APPROVAL (submit; QUOTATION_DISCOUNT approval on the largest line discount) → APPROVED
--   → SENT → ACCEPTED, or LOST from APPROVED / SENT. A rejected approval returns it to DRAFT. Whoever created or
--   submitted a quotation approves no step (approval engine + guard below).
--   Approved = locked: after DRAFT only the status moves. A change is a new version (revise): same doc_no,
--   version + 1, supersedes_id = the version it replaces, starting DRAFT; the replaced version moves no more.
--   A version may be revised once (UNIQUE supersedes_id), only from APPROVED or SENT.
--   Lines (each with its cost sheet per 1,000 of the line's unit: RM, PM, conversion, overhead, margin):
--     sheet_price     = (rm + pm + conversion + overhead + margin) / 1000, 6 dp
--     reference_price = the list price on the quotation date (catalog.priceOn), else the sheet price
--     discount        = (reference − quoted) / reference × 100, 4 dp, never below 0
--     line_amount     = qty × quoted unit price, 2 dp
--   A PKR quoted price is never above the MRP on any day from the quotation date to valid_until (master.mrp_ceiling).
--   The quotation date is the day it is submitted (core.today(); no backdating); SENT / ACCEPTED only while valid.

CREATE TABLE sales.quotations (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id            BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no                TEXT          NOT NULL,
  version               INTEGER       NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 999),
  supersedes_id         BIGINT        UNIQUE REFERENCES sales.quotations (id) ON DELETE RESTRICT,
  customer_id           BIGINT        NOT NULL REFERENCES master.customers (id) ON DELETE RESTRICT,
  quotation_date        DATE          NOT NULL,
  valid_until           DATE          NOT NULL,
  currency              TEXT          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  notes                 TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  total_amount          NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  max_discount_percent  NUMERIC(9,4)  NOT NULL DEFAULT 0 CHECK (max_discount_percent BETWEEN 0 AND 100),
  revision_reason       TEXT          CHECK (revision_reason IS NULL OR length(trim(revision_reason)) BETWEEN 3 AND 500),
  submitted_by          BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  submitted_at          TIMESTAMPTZ,
  status                TEXT          NOT NULL CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'SENT', 'ACCEPTED', 'LOST')),
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by            BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by            BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no, version),
  CHECK (valid_until >= quotation_date),
  CHECK ((version = 1) = (supersedes_id IS NULL)),
  CHECK ((version = 1) = (revision_reason IS NULL)),
  CHECK (supersedes_id IS DISTINCT FROM id),
  CHECK (status = 'DRAFT' OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL))
);
CREATE INDEX quotations_customer_idx ON sales.quotations (customer_id, status);
SELECT core.enable_audit('sales.quotations');
SELECT core.enable_touch('sales.quotations');
SELECT core.forbid_delete('sales.quotations');
SELECT core.require_transition('sales.quotations');

CREATE TABLE sales.quotation_lines (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  quotation_id      BIGINT        NOT NULL REFERENCES sales.quotations (id) ON DELETE RESTRICT,
  line_no           INTEGER       NOT NULL CHECK (line_no BETWEEN 1 AND 999),
  item_id           BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  uom_id            BIGINT        NOT NULL REFERENCES master.uoms (id) ON DELETE RESTRICT,
  qty               NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  -- Cost sheet per 1,000 of the line's unit (PKR amounts in the quotation currency).
  rm_cost           NUMERIC(18,2) NOT NULL CHECK (rm_cost >= 0),
  pm_cost           NUMERIC(18,2) NOT NULL CHECK (pm_cost >= 0),
  conversion_cost   NUMERIC(18,2) NOT NULL CHECK (conversion_cost >= 0),
  overhead_cost     NUMERIC(18,2) NOT NULL CHECK (overhead_cost >= 0),
  margin            NUMERIC(18,2) NOT NULL CHECK (margin >= 0),
  sheet_price       NUMERIC(18,6) NOT NULL,
  -- The list price on the quotation date (customer list first, then general), when there is one.
  price_list_id     BIGINT        REFERENCES master.price_lists (id) ON DELETE RESTRICT,
  list_price        NUMERIC(18,6) CHECK (list_price > 0),
  reference_price   NUMERIC(18,6) NOT NULL CHECK (reference_price > 0),
  unit_price        NUMERIC(18,6) NOT NULL CHECK (unit_price > 0),
  discount_percent  NUMERIC(9,4)  NOT NULL CHECK (discount_percent BETWEEN 0 AND 100),
  line_amount       NUMERIC(18,2) NOT NULL,
  notes             TEXT          CHECK (notes IS NULL OR length(notes) <= 500),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (quotation_id, line_no),
  CHECK (rm_cost + pm_cost + conversion_cost + overhead_cost > 0),               -- a cost sheet is filled in
  CHECK (sheet_price = round((rm_cost + pm_cost + conversion_cost + overhead_cost + margin) / 1000, 6)),
  CHECK ((price_list_id IS NULL) = (list_price IS NULL)),
  CHECK (reference_price = coalesce(list_price, sheet_price)),
  CHECK (discount_percent = greatest(0, round((reference_price - unit_price) / reference_price * 100, 4))),
  CHECK (line_amount = round(qty * unit_price, 2))
);
CREATE INDEX quotation_lines_quotation_idx ON sales.quotation_lines (quotation_id);
CREATE INDEX quotation_lines_item_idx ON sales.quotation_lines (item_id);
SELECT core.enable_audit('sales.quotation_lines');
SELECT core.enable_touch('sales.quotation_lines');

-- ---------------------------------------------------------------- helpers
-- The customer of a quotation is ACTIVE.
CREATE FUNCTION sales.assert_customer_active(p_customer BIGINT) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  c RECORD;
BEGIN
  SELECT code, status INTO c FROM master.customers WHERE id = p_customer;
  IF c.status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_ACTIVE: customer % is not active', coalesce(c.code, p_customer::text) USING ERRCODE = 'P0001';
  END IF;
END;
$$;

-- A quoted item is an active product; a contract (toll) product is quoted only to its own customer.
CREATE FUNCTION sales.assert_item_quotable(p_item BIGINT, p_customer BIGINT) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  p RECORD;
BEGIN
  SELECT pr.customer_id, pr.is_active, i.code, i.status INTO p
    FROM master.products pr JOIN master.items i ON i.id = pr.item_id
   WHERE pr.item_id = p_item;
  IF NOT FOUND OR NOT p.is_active OR p.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: item % is not an active product', p_item USING ERRCODE = 'P0001';
  END IF;
  IF p.customer_id IS NOT NULL AND p.customer_id <> p_customer THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: % is a contract product of another customer', p.code USING ERRCODE = 'P0001';
  END IF;
END;
$$;

-- Every PKR line of a quotation is within the MRP on every day from p_from to p_to.
CREATE FUNCTION sales.assert_quotation_within_mrp(p_quotation BIGINT) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  q  sales.quotations%ROWTYPE;
  ln RECORD;
  ceiling NUMERIC;
BEGIN
  SELECT * INTO q FROM sales.quotations WHERE id = p_quotation;
  IF q.currency <> 'PKR' THEN
    RETURN;
  END IF;
  FOR ln IN SELECT l.line_no, l.item_id, l.uom_id, l.unit_price FROM sales.quotation_lines l WHERE l.quotation_id = p_quotation LOOP
    ceiling := master.mrp_ceiling(ln.item_id, ln.uom_id, q.quotation_date, q.valid_until);
    IF ceiling IS NOT NULL AND ln.unit_price > ceiling THEN
      RAISE EXCEPTION 'PRICE_ABOVE_MRP: quotation % line % unit price % is above the MRP (% in this unit) on some of its days',
        q.doc_no, ln.line_no, ln.unit_price, round(ceiling, 6) USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------- header guard
CREATE FUNCTION sales.guard_quotations() RETURNS trigger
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
CREATE TRIGGER guard_quotations BEFORE INSERT OR UPDATE ON sales.quotations
  FOR EACH ROW EXECUTE FUNCTION sales.guard_quotations();

-- ---------------------------------------------------------------- line guard
-- Lines change only while the quotation is DRAFT; the item is quotable to its customer; a PKR price stays within
-- the MRP on the quotation's days.
CREATE FUNCTION sales.guard_quotation_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  q       sales.quotations%ROWTYPE;
  ceiling NUMERIC;
BEGIN
  SELECT * INTO q FROM sales.quotations WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.quotation_id ELSE NEW.quotation_id END;
  IF q.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: quotation % v% is % and its lines can no longer change', q.doc_no, q.version, q.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.quotation_id <> OLD.quotation_id THEN
    RAISE EXCEPTION 'FORBIDDEN: a line never moves to another quotation' USING ERRCODE = 'P0001';
  END IF;
  PERFORM sales.assert_item_quotable(NEW.item_id, q.customer_id);
  IF q.currency = 'PKR' THEN
    ceiling := master.mrp_ceiling(NEW.item_id, NEW.uom_id, q.quotation_date, q.valid_until);
    IF ceiling IS NOT NULL AND NEW.unit_price > ceiling THEN
      RAISE EXCEPTION 'PRICE_ABOVE_MRP: unit price % is above the MRP (% in this unit) on some days of quotation %',
        NEW.unit_price, round(ceiling, 6), q.doc_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_quotation_lines BEFORE INSERT OR UPDATE OR DELETE ON sales.quotation_lines
  FOR EACH ROW EXECUTE FUNCTION sales.guard_quotation_lines();
