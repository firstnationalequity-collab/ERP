-- 0049 · M5 task 4 · Sales orders with a credit check on confirm; ON_CREDIT_HOLD waits for the Finance Manager.
-- (architecture §3 "Sales order over credit limit", §4 "Sales order", §7.4; build-plan M5; details are agent
--  defaults, PENDING OWNER: docs/decisions.md 30-11-2026, docs/verification-list.md Sales / Finance.)
--
--   Status: DRAFT → CONFIRMED (credit check passes) or ON_CREDIT_HOLD (SO_CREDIT approval on the excess, Finance
--   Manager) → CONFIRMED; a rejected hold returns to DRAFT. CANCELLED from DRAFT / ON_CREDIT_HOLD / CONFIRMED while
--   nothing is dispatched. PARTIALLY_DISPATCHED / DISPATCHED / CLOSED come with delivery orders (M7).
--   Price (architecture §7.4): each line takes the price of an ACCEPTED quotation line (latest version, valid on the
--   order date, same customer and currency) or of the ACTIVE price list in force on the order date (customer's list,
--   else the general list; catalog.priceOn). Never typed. A PKR price is within the MRP on the order date.
--   Credit check (on confirm, dated core.today()):
--     exposure = open AR (GL: ACCOUNTS_RECEIVABLE lines of the customer, POSTED / REVERSED journals)
--              + unbilled confirmed orders ((total − invoiced) × rate, statuses CONFIRMED / PARTIALLY_DISPATCHED /
--                DISPATCHED, other orders) + this order in PKR (rate of fin.exchange_rates for exports)
--     exposure ≤ credit limit → CONFIRMED; above → ON_CREDIT_HOLD. Every check is kept (sales.credit_checks).
--   Approved / confirmed = locked: after DRAFT only the status moves (invoiced / paid amounts come with M8).

CREATE TABLE sales.sales_orders (
  id                      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id              BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no                  TEXT          NOT NULL,
  customer_id             BIGINT        NOT NULL REFERENCES master.customers (id) ON DELETE RESTRICT,
  quotation_id            BIGINT        REFERENCES sales.quotations (id) ON DELETE RESTRICT,
  order_date              DATE          NOT NULL,
  currency                TEXT          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- PKR per 1 unit of the currency on the order date (1 for PKR), copied on confirm.
  exchange_rate           NUMERIC(18,6) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  rate_date               DATE,
  customer_po_ref         TEXT          CHECK (customer_po_ref IS NULL OR length(trim(customer_po_ref)) BETWEEN 1 AND 60),
  requested_delivery_date DATE,
  notes                   TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  total_amount            NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  invoiced_amount         NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (invoiced_amount >= 0),
  paid_amount             NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  confirmed_by            BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  confirmed_at            TIMESTAMPTZ,
  status                  TEXT          NOT NULL CHECK (status IN (
                            'DRAFT', 'ON_CREDIT_HOLD', 'CONFIRMED', 'PARTIALLY_DISPATCHED', 'DISPATCHED', 'CLOSED', 'CANCELLED')),
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by              BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by              BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  CHECK (currency <> 'PKR' OR exchange_rate = 1),
  CHECK (requested_delivery_date IS NULL OR requested_delivery_date >= order_date),
  CHECK (invoiced_amount <= total_amount),
  CHECK (status IN ('DRAFT', 'CANCELLED') OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL AND rate_date IS NOT NULL))
);
CREATE INDEX sales_orders_customer_idx ON sales.sales_orders (customer_id, status);
CREATE INDEX sales_orders_quotation_idx ON sales.sales_orders (quotation_id);
SELECT core.enable_audit('sales.sales_orders');
SELECT core.enable_touch('sales.sales_orders');
SELECT core.forbid_delete('sales.sales_orders');
SELECT core.require_transition('sales.sales_orders');

CREATE TABLE sales.sales_order_lines (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id          BIGINT        NOT NULL REFERENCES sales.sales_orders (id) ON DELETE RESTRICT,
  line_no           INTEGER       NOT NULL CHECK (line_no BETWEEN 1 AND 999),
  item_id           BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  uom_id            BIGINT        NOT NULL REFERENCES master.uoms (id) ON DELETE RESTRICT,
  qty               NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  unit_price        NUMERIC(18,6) NOT NULL CHECK (unit_price > 0),
  price_source      TEXT          NOT NULL CHECK (price_source IN ('QUOTATION', 'PRICE_LIST')),
  quotation_line_id BIGINT        REFERENCES sales.quotation_lines (id) ON DELETE RESTRICT,
  price_list_id     BIGINT        REFERENCES master.price_lists (id) ON DELETE RESTRICT,
  line_amount       NUMERIC(18,2) NOT NULL,
  dispatched_qty    NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (dispatched_qty >= 0 AND dispatched_qty <= qty),
  notes             TEXT          CHECK (notes IS NULL OR length(notes) <= 500),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (order_id, line_no),
  CHECK ((price_source = 'QUOTATION') = (quotation_line_id IS NOT NULL)),
  CHECK ((price_source = 'PRICE_LIST') = (price_list_id IS NOT NULL)),
  CHECK (line_amount = round(qty * unit_price, 2))
);
CREATE INDEX sales_order_lines_order_idx ON sales.sales_order_lines (order_id);
CREATE INDEX sales_order_lines_item_idx ON sales.sales_order_lines (item_id);
SELECT core.enable_audit('sales.sales_order_lines');
SELECT core.enable_touch('sales.sales_order_lines');

-- Every credit check made on confirm (insert-only): what Finance sees in the credit-hold queue.
CREATE TABLE sales.credit_checks (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id       BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id         BIGINT        NOT NULL REFERENCES sales.sales_orders (id) ON DELETE RESTRICT,
  checked_on       DATE          NOT NULL,
  credit_limit     NUMERIC(18,2) NOT NULL CHECK (credit_limit >= 0),
  open_ar          NUMERIC(18,2) NOT NULL,
  unbilled_orders  NUMERIC(18,2) NOT NULL CHECK (unbilled_orders >= 0),
  order_amount     NUMERIC(18,2) NOT NULL CHECK (order_amount >= 0),  -- this order in PKR
  exposure         NUMERIC(18,2) NOT NULL,
  excess           NUMERIC(18,2) NOT NULL CHECK (excess >= 0),
  result           TEXT          NOT NULL CHECK (result IN ('PASS', 'HOLD')),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (exposure = open_ar + unbilled_orders + order_amount),
  CHECK (excess = greatest(0, exposure - credit_limit)),
  CHECK ((result = 'PASS') = (excess = 0))
);
CREATE INDEX credit_checks_order_idx ON sales.credit_checks (order_id, id);
SELECT core.enable_audit('sales.credit_checks');
SELECT core.forbid_delete('sales.credit_checks');

CREATE FUNCTION sales.forbid_credit_check_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'APPEND_ONLY: credit checks are never changed' USING ERRCODE = 'P0001';
END;
$$;
CREATE TRIGGER forbid_credit_check_update BEFORE UPDATE ON sales.credit_checks
  FOR EACH ROW EXECUTE FUNCTION sales.forbid_credit_check_update();

-- ---------------------------------------------------------------- credit exposure (the DB's own figures)
-- Open AR of a customer: debit − credit of its lines on accounts mapped to ACCOUNTS_RECEIVABLE.
CREATE FUNCTION sales.open_ar(p_customer BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)
    FROM fin.journal_lines l
    JOIN fin.journal_entries e ON e.id = l.entry_id
   WHERE l.customer_id = p_customer AND e.status IN ('POSTED', 'REVERSED')
     AND l.account_id IN (SELECT pr.account_id FROM fin.posting_rules pr
                           WHERE pr.company_id = e.company_id AND pr.account_role = 'ACCOUNTS_RECEIVABLE');
$$;

-- Confirmed orders of a customer not yet invoiced, in PKR, leaving one order out.
CREATE FUNCTION sales.unbilled_orders(p_customer BIGINT, p_except BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(round((o.total_amount - o.invoiced_amount) * o.exchange_rate, 2)), 0)::numeric(18,2)
    FROM sales.sales_orders o
   WHERE o.customer_id = p_customer AND o.id <> p_except
     AND o.status IN ('CONFIRMED', 'PARTIALLY_DISPATCHED', 'DISPATCHED');
$$;

-- ---------------------------------------------------------------- price checks
-- Every line is priced from its source on the order date; PKR lines within the MRP on that day.
CREATE FUNCTION sales.assert_order_prices(p_order BIGINT) RETURNS void
LANGUAGE plpgsql STABLE AS $$
DECLARE
  o       sales.sales_orders%ROWTYPE;
  ln      RECORD;
  ceiling NUMERIC;
BEGIN
  SELECT * INTO o FROM sales.sales_orders WHERE id = p_order;
  FOR ln IN SELECT * FROM sales.sales_order_lines WHERE order_id = p_order LOOP
    IF ln.price_source = 'QUOTATION' THEN
      IF NOT EXISTS (
        SELECT 1 FROM sales.quotation_lines ql JOIN sales.quotations q ON q.id = ql.quotation_id
         WHERE ql.id = ln.quotation_line_id AND q.id = o.quotation_id AND q.status = 'ACCEPTED'
           AND q.customer_id = o.customer_id AND q.currency = o.currency
           AND o.order_date BETWEEN q.quotation_date AND q.valid_until
           AND NOT EXISTS (SELECT 1 FROM sales.quotations n WHERE n.supersedes_id = q.id)
           AND ql.item_id = ln.item_id AND ql.uom_id = ln.uom_id AND ql.unit_price = ln.unit_price) THEN
        RAISE EXCEPTION 'PRICE_MISMATCH: order % line % is not priced from a line of its ACCEPTED, valid quotation', o.doc_no, ln.line_no
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM master.price_list_lines pl JOIN master.price_lists p ON p.id = pl.price_list_id
         WHERE p.id = ln.price_list_id AND p.status = 'ACTIVE' AND p.is_active AND p.currency = o.currency
           AND (p.customer_id IS NULL OR p.customer_id = o.customer_id)
           AND o.order_date >= p.valid_from AND (p.valid_to IS NULL OR o.order_date <= p.valid_to)
           AND pl.is_active AND pl.item_id = ln.item_id AND pl.uom_id = ln.uom_id AND pl.unit_price = ln.unit_price) THEN
        RAISE EXCEPTION 'PRICE_MISMATCH: order % line % is not the price list price on %', o.doc_no, ln.line_no, o.order_date
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
    IF o.currency = 'PKR' THEN
      ceiling := master.mrp_ceiling(ln.item_id, ln.uom_id, o.order_date, o.order_date);
      IF ceiling IS NOT NULL AND ln.unit_price > ceiling THEN
        RAISE EXCEPTION 'PRICE_ABOVE_MRP: order % line % unit price % is above the MRP (% in this unit) on %',
          o.doc_no, ln.line_no, ln.unit_price, round(ceiling, 6), o.order_date USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------- header guard
CREATE FUNCTION sales.guard_sales_orders() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  chk         sales.credit_checks%ROWTYPE;
  lines_total NUMERIC(18,2);
  c           RECORD;
  exposure    NUMERIC(18,2);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.confirmed_by IS NOT NULL OR NEW.invoiced_amount <> 0 OR NEW.paid_amount <> 0 THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a sales order starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    PERFORM sales.assert_customer_active(NEW.customer_id);
    RETURN NEW;
  END IF;

  -- Locked once out of DRAFT: only the status moves (and, from M7 / M8, dispatch and invoicing amounts).
  IF OLD.status <> 'DRAFT'
     AND (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by', 'confirmed_by', 'confirmed_at', 'order_date', 'exchange_rate', 'rate_date'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by', 'confirmed_by', 'confirmed_at', 'order_date', 'exchange_rate', 'rate_date']) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: sales order % is % and can no longer be edited', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'DRAFT' AND NOT (OLD.status = 'ON_CREDIT_HOLD' AND NEW.status IN ('CONFIRMED', 'DRAFT'))
     AND (NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by OR NEW.order_date <> OLD.order_date
          OR NEW.exchange_rate <> OLD.exchange_rate OR NEW.rate_date IS DISTINCT FROM OLD.rate_date) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: sales order % keeps its confirmation data', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.doc_no <> OLD.doc_no THEN
    RAISE EXCEPTION 'RECORD_LOCKED: sales order % keeps its number', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.customer_id <> OLD.customer_id THEN
    PERFORM sales.assert_customer_active(NEW.customer_id);
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status IN ('CONFIRMED', 'ON_CREDIT_HOLD') AND OLD.status = 'DRAFT' THEN
      IF NEW.confirmed_by IS DISTINCT FROM core.current_user_id() OR NEW.order_date <> core.today() THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: sales order % is confirmed by the confirmer and dated the day it is confirmed', OLD.doc_no
          USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_customer_active(NEW.customer_id);
      IF NOT EXISTS (SELECT 1 FROM sales.sales_order_lines WHERE order_id = NEW.id) THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: sales order % has no lines', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      SELECT coalesce(sum(line_amount), 0) INTO lines_total FROM sales.sales_order_lines WHERE order_id = NEW.id;
      IF lines_total <> NEW.total_amount THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: sales order % total does not match its lines', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_order_prices(NEW.id);
      -- The credit check of this confirmation, made in this transaction, and the DB's own exposure.
      SELECT * INTO chk FROM sales.credit_checks WHERE order_id = NEW.id ORDER BY id DESC LIMIT 1;
      IF NOT FOUND OR chk.created_at <> now() OR chk.checked_on <> NEW.order_date
         OR chk.order_amount <> round(NEW.total_amount * NEW.exchange_rate, 2) THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: sales order % is confirmed only with its credit check', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      SELECT credit_limit INTO c FROM master.customers WHERE id = NEW.customer_id;
      exposure := sales.open_ar(NEW.customer_id) + sales.unbilled_orders(NEW.customer_id, NEW.id) + chk.order_amount;
      IF chk.credit_limit <> c.credit_limit OR chk.exposure <> exposure THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: the credit check of sales order % does not match the ledger', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      IF (NEW.status = 'CONFIRMED') <> (chk.result = 'PASS') THEN
        RAISE EXCEPTION 'CREDIT_LIMIT_EXCEEDED: sales order % exceeds the credit limit by %; it waits on ON_CREDIT_HOLD for the Finance Manager',
          OLD.doc_no, chk.excess USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.status = 'CONFIRMED' AND OLD.status = 'ON_CREDIT_HOLD' THEN
      IF NOT EXISTS (
           SELECT 1 FROM core.approvals a WHERE a.doc_table = 'sales.sales_orders' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
              AND a.id = (SELECT max(a2.id) FROM core.approvals a2 WHERE a2.doc_table = 'sales.sales_orders' AND a2.doc_id = NEW.id::text))
         OR EXISTS (
           SELECT 1 FROM core.approvals a JOIN core.approval_steps s ON s.approval_id = a.id
            WHERE a.doc_table = 'sales.sales_orders' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
              AND s.acted_by IN (NEW.created_by, NEW.confirmed_by)) THEN
        RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: sales order % leaves credit hold only through its approval, by someone other than its creator and confirmer',
          OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      PERFORM sales.assert_customer_active(NEW.customer_id);
    ELSIF NEW.status = 'DRAFT' AND OLD.status = 'ON_CREDIT_HOLD' THEN
      NULL;  -- the credit approval was rejected
    ELSIF NEW.status = 'CANCELLED' AND OLD.status IN ('DRAFT', 'ON_CREDIT_HOLD', 'CONFIRMED') THEN
      IF EXISTS (SELECT 1 FROM sales.sales_order_lines WHERE order_id = NEW.id AND dispatched_qty > 0) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: sales order % has dispatches and cannot be cancelled', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
    ELSE
      -- PARTIALLY_DISPATCHED / DISPATCHED / CLOSED come with delivery orders (M7).
      RAISE EXCEPTION 'INVALID_TRANSITION: sales order % cannot move from % to %', OLD.doc_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_sales_orders BEFORE INSERT OR UPDATE ON sales.sales_orders
  FOR EACH ROW EXECUTE FUNCTION sales.guard_sales_orders();

-- ---------------------------------------------------------------- line guard
CREATE FUNCTION sales.guard_sales_order_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o sales.sales_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM sales.sales_orders WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
  IF o.status <> 'DRAFT' THEN
    -- Delivery orders (M7) will move dispatched_qty; nothing else changes after DRAFT.
    IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - ARRAY['dispatched_qty', 'updated_at', 'updated_by'])
                            IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['dispatched_qty', 'updated_at', 'updated_by'])
       AND NEW.dispatched_qty = OLD.dispatched_qty THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'RECORD_LOCKED: sales order % is % and its lines can no longer change', o.doc_no, o.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.order_id <> OLD.order_id THEN
    RAISE EXCEPTION 'FORBIDDEN: a line never moves to another order' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.dispatched_qty <> 0 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a draft order line has nothing dispatched' USING ERRCODE = 'P0001';
  END IF;
  PERFORM sales.assert_item_quotable(NEW.item_id, o.customer_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_sales_order_lines BEFORE INSERT OR UPDATE OR DELETE ON sales.sales_order_lines
  FOR EACH ROW EXECUTE FUNCTION sales.guard_sales_order_lines();
