-- 0050 · M5 owner correction 30-11-2026 · Credit-hold release shows the customer's other held orders.
--   The release screen shows the customer's other ON_CREDIT_HOLD orders and the exposure if all of them were released
--   too; the credit check record stores that figure (owner: "Owner — confirmed 2026-11-30", docs/decisions.md).
--   * sales.credit_checks gets kind (CONFIRM: made on confirm; RELEASE: made when the Finance Manager's approval
--     releases the hold), other_held_amount (the customer's other ON_CREDIT_HOLD orders in PKR at their confirm rate)
--     and exposure_all_released (= exposure + other_held_amount). Checks made before 0050 are CONFIRM with both NULL.
--   * ON_CREDIT_HOLD → CONFIRMED needs a RELEASE check of the same transaction, dated core.today(), whose figures the
--     DB recomputes (open AR, unbilled confirmed orders, this order, other held orders, credit limit).
--   * A confirm check must also carry the other held orders (recomputed).

ALTER TABLE sales.credit_checks
  ADD COLUMN kind                  TEXT          NOT NULL DEFAULT 'CONFIRM' CHECK (kind IN ('CONFIRM', 'RELEASE')),
  ADD COLUMN other_held_amount     NUMERIC(18,2) CHECK (other_held_amount >= 0),
  ADD COLUMN exposure_all_released NUMERIC(18,2),
  ADD CONSTRAINT credit_checks_all_released_check
    CHECK ((other_held_amount IS NULL) = (exposure_all_released IS NULL)
           AND (exposure_all_released IS NULL OR exposure_all_released = exposure + other_held_amount)),
  ADD CONSTRAINT credit_checks_release_figures_check CHECK (kind = 'CONFIRM' OR other_held_amount IS NOT NULL);
ALTER TABLE sales.credit_checks ALTER COLUMN kind DROP DEFAULT;

-- The customer's other orders waiting on credit hold, in PKR at their confirm rate, leaving one order out.
CREATE FUNCTION sales.held_orders(p_customer BIGINT, p_except BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(round(o.total_amount * o.exchange_rate, 2)), 0)::numeric(18,2)
    FROM sales.sales_orders o
   WHERE o.customer_id = p_customer AND o.id <> p_except AND o.status = 'ON_CREDIT_HOLD';
$$;

CREATE OR REPLACE FUNCTION sales.guard_sales_orders() RETURNS trigger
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
      IF NOT FOUND OR chk.kind <> 'CONFIRM' OR chk.created_at <> now() OR chk.checked_on <> NEW.order_date
         OR chk.order_amount <> round(NEW.total_amount * NEW.exchange_rate, 2) THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: sales order % is confirmed only with its credit check', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      SELECT credit_limit INTO c FROM master.customers WHERE id = NEW.customer_id;
      exposure := sales.open_ar(NEW.customer_id) + sales.unbilled_orders(NEW.customer_id, NEW.id) + chk.order_amount;
      IF chk.credit_limit <> c.credit_limit OR chk.exposure <> exposure
         OR chk.other_held_amount IS DISTINCT FROM sales.held_orders(NEW.customer_id, NEW.id) THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: the credit check of sales order % does not match the ledger', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      IF (NEW.status = 'CONFIRMED') <> (chk.result = 'PASS') THEN
        RAISE EXCEPTION 'CREDIT_LIMIT_EXCEEDED: sales order % exceeds the credit limit by %; it waits on ON_CREDIT_HOLD for the Finance Manager',
          OLD.doc_no, chk.excess USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.status = 'CONFIRMED' AND OLD.status = 'ON_CREDIT_HOLD' THEN
      -- 0050 (owner 30-11-2026): released only with its RELEASE check of this transaction, matching the ledger.
      SELECT * INTO chk FROM sales.credit_checks WHERE order_id = NEW.id ORDER BY id DESC LIMIT 1;
      IF NOT FOUND OR chk.kind <> 'RELEASE' OR chk.created_at <> now() OR chk.checked_on <> core.today()
         OR chk.order_amount <> round(NEW.total_amount * NEW.exchange_rate, 2) THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: sales order % is released only with its release credit check', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
      SELECT credit_limit INTO c FROM master.customers WHERE id = NEW.customer_id;
      exposure := sales.open_ar(NEW.customer_id) + sales.unbilled_orders(NEW.customer_id, NEW.id) + chk.order_amount;
      IF chk.credit_limit <> c.credit_limit OR chk.exposure <> exposure
         OR chk.other_held_amount <> sales.held_orders(NEW.customer_id, NEW.id) THEN
        RAISE EXCEPTION 'CREDIT_CHECK_REQUIRED: the release credit check of sales order % does not match the ledger', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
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
