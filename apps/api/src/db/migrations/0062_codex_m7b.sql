-- Delivery picking reserves RELEASED FG. Production reservations remain APPROVED-only.
-- These fulfillment states were reserved in 0049 and its transition guard refused writing them.
ALTER TABLE sales.sales_orders DROP CONSTRAINT sales_orders_status_check;
ALTER TABLE sales.sales_orders ADD CONSTRAINT sales_orders_status_check CHECK (
  status IN ('DRAFT', 'ON_CREDIT_HOLD', 'CONFIRMED', 'PARTIALLY_DELIVERED', 'DELIVERED', 'CLOSED', 'CANCELLED')
);

-- Partial and complete fulfillment still counts towards exposure until invoiced.
CREATE OR REPLACE FUNCTION sales.unbilled_orders(p_customer BIGINT, p_except BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(round((o.total_amount - o.invoiced_amount) * o.exchange_rate, 2)), 0)::numeric(18,2)
    FROM sales.sales_orders o
   WHERE o.customer_id = p_customer AND o.id <> p_except
     AND o.status IN ('CONFIRMED', 'PARTIALLY_DELIVERED', 'DELIVERED');
$$;

CREATE TABLE sales.delivery_orders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  order_id BIGINT NOT NULL REFERENCES sales.sales_orders(id),
  status TEXT NOT NULL CHECK (status IN ('DRAFT', 'PICKED', 'DISPATCHED', 'CANCELLED')),
  picked_by BIGINT REFERENCES core.users(id),
  picked_at TIMESTAMPTZ,
  dispatched_by BIGINT REFERENCES core.users(id),
  dispatch_esign_id BIGINT UNIQUE REFERENCES core.e_signatures(id),
  dispatched_at TIMESTAMPTZ,
  file_name TEXT,
  checksum TEXT CHECK (checksum ~ '^[0-9a-f]{64}$'),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, doc_no),
  CHECK ((picked_by IS NULL) = (picked_at IS NULL)),
  CHECK (status NOT IN ('PICKED', 'DISPATCHED') OR picked_by IS NOT NULL),
  CHECK (status <> 'DRAFT' OR picked_by IS NULL),
  CHECK ((status = 'DISPATCHED') = (dispatched_by IS NOT NULL AND dispatched_at IS NOT NULL AND dispatch_esign_id IS NOT NULL AND checksum IS NOT NULL AND file_name IS NOT NULL)),
  CHECK (status = 'DISPATCHED' OR num_nonnulls(dispatched_by, dispatched_at, dispatch_esign_id, checksum, file_name) = 0),
  CHECK (dispatched_by IS NULL OR picked_by <> dispatched_by)
);
CREATE INDEX delivery_orders_order_idx ON sales.delivery_orders(order_id);
SELECT core.enable_audit('sales.delivery_orders');
SELECT core.enable_touch('sales.delivery_orders');
SELECT core.forbid_delete('sales.delivery_orders');
SELECT core.require_transition('sales.delivery_orders');

CREATE TABLE sales.delivery_lines (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  delivery_id BIGINT NOT NULL REFERENCES sales.delivery_orders(id),
  order_line_id BIGINT NOT NULL REFERENCES sales.sales_order_lines(id),
  qty NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  base_qty NUMERIC(18,4) NOT NULL CHECK (base_qty > 0),
  owner_customer_id BIGINT REFERENCES master.customers(id),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (delivery_id, order_line_id)
);
CREATE INDEX delivery_lines_order_line_idx ON sales.delivery_lines(order_line_id);
SELECT core.enable_audit('sales.delivery_lines');
SELECT core.make_append_only('sales.delivery_lines');

CREATE TABLE sales.delivery_picks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  line_id BIGINT NOT NULL REFERENCES sales.delivery_lines(id),
  lot_id BIGINT NOT NULL REFERENCES inv.lots(id),
  location_id BIGINT NOT NULL REFERENCES master.locations(id),
  qty NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  override_reason TEXT CHECK (length(btrim(override_reason)) BETWEEN 1 AND 500),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (line_id, lot_id, location_id)
);
SELECT core.enable_audit('sales.delivery_picks');
SELECT core.make_append_only('sales.delivery_picks');

CREATE TABLE sales.return_receipts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  pick_id BIGINT NOT NULL REFERENCES sales.delivery_picks(id),
  lot_id BIGINT NOT NULL UNIQUE REFERENCES inv.lots(id),
  movement_id BIGINT NOT NULL UNIQUE REFERENCES inv.stock_movements(id),
  qty NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, doc_no)
);
CREATE INDEX return_receipts_pick_idx ON sales.return_receipts(pick_id);
SELECT core.enable_audit('sales.return_receipts');
SELECT core.make_append_only('sales.return_receipts');

CREATE FUNCTION sales.assert_delivery_lot(p_line BIGINT, p_lot BIGINT) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  l RECORD;
  f RECORD;
BEGIN
  SELECT dl.company_id, dl.owner_customer_id, sl.item_id INTO f
    FROM sales.delivery_lines dl JOIN sales.sales_order_lines sl ON sl.id = dl.order_line_id WHERE dl.id = p_line;
  SELECT * INTO l FROM inv.lots WHERE id = p_lot FOR UPDATE;
  IF l.company_id IS DISTINCT FROM f.company_id OR l.item_id IS DISTINCT FROM f.item_id
     OR NOT EXISTS (SELECT 1 FROM master.items WHERE id = l.item_id AND type = 'FG') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the picked lot must match the finished-goods line' USING ERRCODE = 'P0001';
  END IF;
  IF l.expiry_date IS NOT NULL AND l.expiry_date <= core.today() THEN
    RAISE EXCEPTION 'LOT_EXPIRED: the picked lot has expired' USING ERRCODE = 'P0001';
  END IF;
  IF l.source = 'PRODUCTION_OUTPUT' AND l.batch_closed_at IS NULL THEN
    RAISE EXCEPTION 'BATCH_NOT_CLOSED: close the batch before picking' USING ERRCODE = 'P0001';
  END IF;
  IF l.status <> 'RELEASED' THEN
    RAISE EXCEPTION 'LOT_NOT_RELEASED: the picked lot must be released by QA' USING ERRCODE = 'P0001';
  END IF;
  IF l.owner_customer_id IS DISTINCT FROM f.owner_customer_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the picked lot has the wrong owner' USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION sales.guard_delivery_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d sales.delivery_orders%ROWTYPE;
  o sales.sales_orders%ROWTYPE;
  l sales.sales_order_lines%ROWTYPE;
  held NUMERIC;
  expected_owner BIGINT;
  base_unit BIGINT;
  converted NUMERIC;
BEGIN
  SELECT * INTO d FROM sales.delivery_orders WHERE id = NEW.delivery_id;
  SELECT * INTO o FROM sales.sales_orders WHERE id = d.order_id FOR UPDATE;
  SELECT * INTO l FROM sales.sales_order_lines WHERE id = NEW.order_line_id;
  IF NOT core.user_holds_key(core.current_user_id(), 'fg.delivery.manage')
     OR d.status IS DISTINCT FROM 'DRAFT' OR d.company_id IS DISTINCT FROM NEW.company_id
     OR l.order_id IS DISTINCT FROM o.id OR o.status NOT IN ('CONFIRMED','PARTIALLY_DELIVERED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: create deliveries only against open confirmed order lines' USING ERRCODE = 'P0001';
  END IF;
  SELECT customer_id INTO expected_owner FROM master.products WHERE item_id = l.item_id;
  IF expected_owner IS DISTINCT FROM NEW.owner_customer_id OR (expected_owner IS NOT NULL AND expected_owner <> o.customer_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the delivery line must use the product owner' USING ERRCODE = 'P0001';
  END IF;
  SELECT base_uom_id INTO base_unit FROM master.items WHERE id = l.item_id AND type = 'FG';
  IF l.uom_id = base_unit THEN
    converted := NEW.qty;
  ELSE
    SELECT CASE WHEN c.from_uom_id = l.uom_id THEN NEW.qty * c.factor ELSE NEW.qty / c.factor END INTO converted
      FROM master.uom_conversions c
      WHERE c.company_id = NEW.company_id AND c.is_active AND (c.item_id IS NULL OR c.item_id = l.item_id)
        AND ((c.from_uom_id = l.uom_id AND c.to_uom_id = base_unit) OR (c.from_uom_id = base_unit AND c.to_uom_id = l.uom_id))
      ORDER BY (c.from_uom_id = l.uom_id) DESC, (c.item_id IS NOT NULL) DESC LIMIT 1;
  END IF;
  IF NEW.base_qty IS DISTINCT FROM round(converted, 4) THEN
    RAISE EXCEPTION 'UNIT_NOT_CONVERTIBLE: pick quantity must match the sales quantity in the stock unit' USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(sum(dl.qty), 0) INTO held FROM sales.delivery_lines dl JOIN sales.delivery_orders dd ON dd.id = dl.delivery_id
    WHERE dl.order_line_id = l.id AND dd.status IN ('DRAFT','PICKED');
  IF NEW.qty + held > l.qty - l.dispatched_qty THEN
    RAISE EXCEPTION 'DELIVERY_EXCEEDS_OPEN: the requested quantity exceeds the open sales order quantity' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_delivery_line BEFORE INSERT ON sales.delivery_lines FOR EACH ROW EXECUTE FUNCTION sales.guard_delivery_line();

CREATE FUNCTION sales.guard_delivery_pick() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d sales.delivery_orders%ROWTYPE;
  on_hand NUMERIC;
  held NUMERIC;
BEGIN
  SELECT dd.* INTO d FROM sales.delivery_orders dd JOIN sales.delivery_lines dl ON dl.delivery_id = dd.id
    WHERE dl.id = NEW.line_id FOR UPDATE OF dd;
  IF d.status IS DISTINCT FROM 'DRAFT' OR d.company_id IS DISTINCT FROM NEW.company_id
     OR NOT core.user_holds_key(core.current_user_id(), 'fg.delivery.manage') OR NEW.created_by <> core.current_user_id() THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: only an authorized picker can add picks to a draft delivery' USING ERRCODE = 'P0001';
  END IF;
  PERFORM sales.assert_delivery_lot(NEW.line_id, NEW.lot_id);
  IF NOT EXISTS (SELECT 1 FROM master.locations WHERE id = NEW.location_id AND company_id = NEW.company_id AND is_active) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: pick from an active location' USING ERRCODE = 'P0001';
  END IF;
  SELECT b.qty INTO on_hand FROM inv.stock_balances b WHERE b.location_id = NEW.location_id AND b.lot_id = NEW.lot_id FOR UPDATE;
  SELECT coalesce(sum(p.qty), 0) INTO held FROM sales.delivery_picks p
    JOIN sales.delivery_lines dl ON dl.id = p.line_id JOIN sales.delivery_orders dd ON dd.id = dl.delivery_id
    WHERE p.lot_id = NEW.lot_id AND p.location_id = NEW.location_id AND (dd.status = 'PICKED' OR dd.id = d.id);
  IF NEW.qty > coalesce(on_hand, 0) - held THEN
    RAISE EXCEPTION 'INSUFFICIENT_STOCK: the location has insufficient stock for the pick' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_delivery_pick BEFORE INSERT ON sales.delivery_picks FOR EACH ROW EXECUTE FUNCTION sales.guard_delivery_pick();

CREATE FUNCTION sales.guard_delivery_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o sales.sales_orders%ROWTYPE;
  sig core.e_signatures%ROWTYPE;
  actor BIGINT := core.current_user_id();
BEGIN
  SELECT * INTO o FROM sales.sales_orders WHERE id = NEW.order_id FOR UPDATE;
  IF o.company_id IS DISTINCT FROM NEW.company_id OR (o.status NOT IN ('CONFIRMED','PARTIALLY_DELIVERED') AND NOT (TG_OP = 'UPDATE' AND NEW.status = 'CANCELLED')) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: delivery needs an open confirmed sales order' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NOT core.user_holds_key(actor, 'fg.delivery.manage') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an authorized user creates delivery orders in DRAFT' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','picked_at','picked_by','dispatched_at','dispatched_by','dispatch_esign_id','file_name','checksum','updated_at','updated_by'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','picked_at','picked_by','dispatched_at','dispatched_by','dispatch_esign_id','file_name','checksum','updated_at','updated_by'])
     OR OLD.status IN ('DISPATCHED','CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: delivery orders keep their identity and terminal orders are immutable' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status <> 'PICKED' AND (NEW.picked_by, NEW.picked_at) IS DISTINCT FROM (OLD.picked_by, OLD.picked_at) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the pick evidence is immutable' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'DRAFT' AND NEW.status = 'PICKED' THEN
    NEW.picked_at := now();
    IF NOT core.user_holds_key(actor, 'fg.delivery.manage') OR NEW.picked_by IS DISTINCT FROM actor
       OR NOT EXISTS (SELECT 1 FROM sales.delivery_lines WHERE delivery_id = OLD.id)
       OR EXISTS (
          SELECT 1 FROM sales.delivery_lines l WHERE l.delivery_id = OLD.id AND l.base_qty IS DISTINCT FROM
            (SELECT sum(p.qty) FROM sales.delivery_picks p WHERE p.line_id = l.id AND p.created_by = actor AND p.created_at = now())
       ) OR EXISTS (
          SELECT 1 FROM sales.delivery_picks p JOIN sales.delivery_lines l ON l.id = p.line_id WHERE l.delivery_id = OLD.id
          GROUP BY p.lot_id HAVING sum(p.qty) IS DISTINCT FROM
            (SELECT r.qty FROM inv.stock_reservations r WHERE r.lot_id = p.lot_id AND r.ref_doc_type = 'DELIVERY_ORDER' AND r.ref_doc_id = OLD.id)
       ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: all delivery quantities need reserved picks' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status = 'PICKED' AND NEW.status = 'DISPATCHED' THEN
    NEW.dispatched_at := now();
    IF NOT core.user_holds_key(actor, 'fg.gatepass.approve') OR NEW.dispatched_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'FORBIDDEN: dispatch needs Warehouse Manager approval' USING ERRCODE = 'P0001';
    END IF;
    IF actor = OLD.picked_by THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the picker cannot dispatch' USING ERRCODE = 'P0001';
    END IF;
    PERFORM 1 FROM master.customers WHERE id = o.customer_id FOR SHARE;
    PERFORM sales.assert_customer_active(o.customer_id);
    SELECT * INTO sig FROM core.e_signatures WHERE id = NEW.dispatch_esign_id;
    IF sig.user_id IS DISTINCT FROM actor OR sig.company_id IS DISTINCT FROM NEW.company_id OR sig.meaning IS DISTINCT FROM 'APPROVED'
       OR sig.record_table IS DISTINCT FROM 'sales.delivery_orders' OR sig.record_id IS DISTINCT FROM OLD.id::text
       OR sig.tx_id IS DISTINCT FROM txid_current() THEN
      RAISE EXCEPTION 'ESIGN_FAILED: dispatch requires the current actor signature' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      WITH picked AS (
        SELECT p.lot_id, p.location_id, sum(p.qty) AS qty FROM sales.delivery_picks p
          JOIN sales.delivery_lines l ON l.id = p.line_id WHERE l.delivery_id = OLD.id GROUP BY p.lot_id, p.location_id
      ), posted AS (
        SELECT m.lot_id, m.from_location_id AS location_id, -sum(m.qty) AS qty FROM inv.stock_movements m
          WHERE m.ref_doc_type = 'DELIVERY_ORDER' AND m.ref_doc_id = OLD.id
            AND m.movement_type = 'DISPATCH' AND m.customer_id = o.customer_id AND m.created_at = now()
          GROUP BY m.lot_id, m.from_location_id
      )
      SELECT 1 FROM picked FULL JOIN posted USING (lot_id, location_id) WHERE picked.qty IS DISTINCT FROM posted.qty
    ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: dispatch movements must match every pick' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status IN ('DRAFT','PICKED') AND NEW.status = 'CANCELLED' THEN
    IF NOT core.user_holds_key(actor, 'fg.delivery.manage') THEN
      RAISE EXCEPTION 'FORBIDDEN: cancelling a delivery requires fg.delivery.manage' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    RAISE EXCEPTION 'INVALID_TRANSITION: invalid delivery transition' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status IN ('DISPATCHED','CANCELLED') AND EXISTS (
    SELECT 1 FROM inv.stock_reservations WHERE ref_doc_type = 'DELIVERY_ORDER' AND ref_doc_id = NEW.id AND qty > 0
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a terminal delivery cannot keep reservations' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_delivery_order BEFORE INSERT OR UPDATE ON sales.delivery_orders FOR EACH ROW EXECUTE FUNCTION sales.guard_delivery_order();

CREATE FUNCTION sales.verify_delivery_commit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'DISPATCHED' AND (
    NOT EXISTS (SELECT 1 FROM core.attachments WHERE record_table = 'sales.delivery_orders'
      AND record_id = NEW.id::text AND sha256 = NEW.checksum AND content_type = 'application/pdf')
    OR EXISTS (
      SELECT 1 FROM sales.sales_order_lines l WHERE l.order_id = NEW.order_id AND l.dispatched_qty IS DISTINCT FROM
        (SELECT coalesce(sum(dl.qty), 0) FROM sales.delivery_lines dl JOIN sales.delivery_orders d ON d.id = dl.delivery_id
          WHERE dl.order_line_id = l.id AND d.status = 'DISPATCHED')
    )
    OR NOT EXISTS (SELECT 1 FROM sales.sales_orders o WHERE o.id = NEW.order_id
      AND o.status = CASE WHEN EXISTS (SELECT 1 FROM sales.sales_order_lines l WHERE l.order_id = o.id AND l.dispatched_qty < l.qty)
        THEN 'PARTIALLY_DELIVERED' ELSE 'DELIVERED' END)
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: dispatch needs its note and matching sales order fulfillment' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER verify_delivery_commit AFTER UPDATE ON sales.delivery_orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION sales.verify_delivery_commit();

CREATE FUNCTION sales.guard_return_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d RECORD;
  m inv.stock_movements%ROWTYPE;
  parent_id BIGINT;
BEGIN
  SELECT p.qty, p.lot_id, so.customer_id, o.company_id, o.status INTO d
    FROM sales.delivery_picks p JOIN sales.delivery_lines l ON l.id = p.line_id
    JOIN sales.delivery_orders o ON o.id = l.delivery_id JOIN sales.sales_orders so ON so.id = o.order_id
    WHERE p.id = NEW.pick_id FOR UPDATE OF o;
  SELECT * INTO m FROM inv.stock_movements WHERE id = NEW.movement_id;
  SELECT coalesce(parent_lot_id, id) INTO parent_id FROM inv.lots WHERE id = d.lot_id;
  IF d.company_id IS DISTINCT FROM NEW.company_id OR d.status IS DISTINCT FROM 'DISPATCHED'
     OR NOT core.user_holds_key(core.current_user_id(), 'fg.delivery.manage')
     OR m.company_id IS DISTINCT FROM NEW.company_id OR m.movement_type IS DISTINCT FROM 'SALES_RETURN'
     OR m.customer_id IS DISTINCT FROM d.customer_id OR m.lot_id IS DISTINCT FROM NEW.lot_id OR m.qty <> NEW.qty
     OR m.created_at <> now()
     OR NOT EXISTS (SELECT 1 FROM inv.lots WHERE id = NEW.lot_id AND source = 'SALES_RETURN' AND status = 'HOLD' AND parent_lot_id = parent_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a receipt needs the matching customer return movement and dispatched pick' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.qty + (SELECT coalesce(sum(qty), 0) FROM sales.return_receipts WHERE pick_id = NEW.pick_id) > d.qty THEN
    RAISE EXCEPTION 'RETURN_EXCEEDS_DISPATCH: the receipt exceeds the dispatched pick quantity' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_return_receipt BEFORE INSERT ON sales.return_receipts FOR EACH ROW EXECUTE FUNCTION sales.guard_return_receipt();

CREATE OR REPLACE FUNCTION inv.guard_stock_reservation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lot RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: reservations are never deleted; release them to zero' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.lot_id IS DISTINCT FROM OLD.lot_id OR NEW.ref_doc_type IS DISTINCT FROM OLD.ref_doc_type
     OR NEW.ref_doc_id IS DISTINCT FROM OLD.ref_doc_id OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a reservation keeps its lot and document' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.qty > OLD.qty THEN
    SELECT company_id, lot_no, status, expiry_date, retest_date INTO lot FROM inv.lots WHERE id = NEW.lot_id FOR SHARE;
    IF lot.company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: lot % is not in this company', NEW.lot_id USING ERRCODE = 'P0001';
    END IF;
    -- Owner 2026-11-27: expiry and retest checked at use.
    IF lot.expiry_date IS NOT NULL AND lot.expiry_date <= core.today() THEN
      RAISE EXCEPTION 'LOT_EXPIRED: lot % expired on %; it is not reserved', lot.lot_no, to_char(lot.expiry_date, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
    END IF;
    IF NEW.ref_doc_type <> 'DELIVERY_ORDER' AND lot.retest_date IS NOT NULL AND lot.retest_date <= core.today() THEN
      RAISE EXCEPTION 'LOT_RETEST_DUE: lot %''s retest date % is reached; it is not reserved', lot.lot_no, to_char(lot.retest_date, 'DD-MM-YYYY')
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.ref_doc_type = 'DELIVERY_ORDER' THEN
      IF NOT EXISTS (
        SELECT 1 FROM sales.delivery_picks p JOIN sales.delivery_lines l ON l.id = p.line_id
        JOIN sales.delivery_orders d ON d.id = l.delivery_id
        WHERE d.id = NEW.ref_doc_id AND d.company_id = NEW.company_id AND d.status = 'DRAFT' AND p.lot_id = NEW.lot_id
          AND p.created_at = now() AND p.created_by = core.current_user_id()
        GROUP BY d.id HAVING sum(p.qty) = NEW.qty
      ) OR lot.status <> 'RELEASED' THEN
        RAISE EXCEPTION 'LOT_NOT_RELEASED: a delivery reservation needs its matching eligible picks' USING ERRCODE = 'P0001';
      END IF;
    ELSIF lot.status <> 'APPROVED' THEN
      RAISE EXCEPTION 'LOT_NOT_APPROVED: lot % is %; only APPROVED lots are reserved', lot.lot_no, lot.status USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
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
      IF EXISTS (SELECT 1 FROM sales.delivery_orders WHERE order_id = OLD.id AND status IN ('DRAFT','PICKED')) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: cancel the open delivery orders before cancelling this sales order' USING ERRCODE = 'P0001';
      END IF;
      IF EXISTS (SELECT 1 FROM sales.sales_order_lines WHERE order_id = NEW.id AND dispatched_qty > 0) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: sales order % has dispatches and cannot be cancelled', OLD.doc_no USING ERRCODE = 'P0001';
      END IF;
    ELSIF OLD.status IN ('CONFIRMED','PARTIALLY_DELIVERED') AND NEW.status IN ('PARTIALLY_DELIVERED','DELIVERED') THEN
      IF NOT core.user_holds_key(core.current_user_id(), 'fg.gatepass.approve') OR NOT EXISTS (
        SELECT 1 FROM sales.delivery_orders WHERE order_id = NEW.id AND status = 'DISPATCHED'
          AND dispatched_by = core.current_user_id() AND dispatched_at = now()
      ) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: fulfillment needs a dispatch in this transaction' USING ERRCODE = 'P0001';
      END IF;
    ELSE
      -- Closing an order remains separate from fulfillment.
      RAISE EXCEPTION 'INVALID_TRANSITION: sales order % cannot move from % to %', OLD.doc_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION sales.guard_sales_order_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o sales.sales_orders%ROWTYPE;
BEGIN
  SELECT * INTO o FROM sales.sales_orders WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
  IF o.status <> 'DRAFT' THEN
    -- Delivery orders (M7) will move dispatched_qty; nothing else changes after DRAFT.
    IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - ARRAY['dispatched_qty', 'updated_at', 'updated_by'])
                            IS NOT DISTINCT FROM (to_jsonb(OLD) - ARRAY['dispatched_qty', 'updated_at', 'updated_by'])
       AND (NEW.dispatched_qty = OLD.dispatched_qty OR (
         o.status IN ('CONFIRMED','PARTIALLY_DELIVERED')
         AND core.user_holds_key(core.current_user_id(), 'fg.gatepass.approve')
         AND NEW.dispatched_qty > OLD.dispatched_qty
         AND NEW.dispatched_qty = (
           SELECT coalesce(sum(l.qty), 0) FROM sales.delivery_lines l JOIN sales.delivery_orders d ON d.id = l.delivery_id
           WHERE l.order_line_id = NEW.id AND d.status = 'DISPATCHED'
         )
       )) THEN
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

CREATE FUNCTION sales.guard_delivery_note_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM sales.delivery_orders d WHERE d.id::text = NEW.record_id AND d.company_id = NEW.company_id
      AND d.status = 'DISPATCHED' AND d.dispatched_at = now() AND d.dispatched_by = core.current_user_id()
      AND d.checksum = NEW.sha256 AND d.file_name = NEW.file_name AND NEW.content_type = 'application/pdf'
  ) OR EXISTS (
    SELECT 1 FROM core.attachments a WHERE a.record_table = 'sales.delivery_orders' AND a.record_id = NEW.record_id
  ) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: store the single generated delivery note with its dispatch' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_delivery_note_attachment BEFORE INSERT ON core.attachments FOR EACH ROW
  WHEN (NEW.record_table = 'sales.delivery_orders') EXECUTE FUNCTION sales.guard_delivery_note_attachment();

CREATE OR REPLACE FUNCTION core.gmp_attachment_tables() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['master.approved_sources', 'qc.coas', 'qc.sample_requests', 'prod.batch_records', 'sales.delivery_orders']::TEXT[];
$$;

CREATE FUNCTION sales.verify_delivery_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM sales.delivery_orders d WHERE d.id = NEW.ref_doc_id
      AND d.company_id = NEW.company_id AND d.status = 'DISPATCHED'
      AND d.dispatched_by = NEW.created_by AND d.dispatched_at = NEW.created_at
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a delivery movement needs its dispatch in this transaction' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER verify_delivery_movement AFTER INSERT ON inv.stock_movements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.ref_doc_type = 'DELIVERY_ORDER' AND NEW.movement_type = 'DISPATCH')
  EXECUTE FUNCTION sales.verify_delivery_movement();

CREATE FUNCTION sales.verify_delivery_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actual NUMERIC;
  expected NUMERIC;
BEGIN
  SELECT r.qty INTO actual FROM inv.stock_reservations r WHERE r.id = NEW.id;
  SELECT coalesce(sum(p.qty), 0) INTO expected FROM sales.delivery_picks p
    JOIN sales.delivery_lines l ON l.id = p.line_id JOIN sales.delivery_orders d ON d.id = l.delivery_id
    WHERE p.lot_id = NEW.lot_id AND d.id = NEW.ref_doc_id AND d.status = 'PICKED';
  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: delivery reservations must match the current picked delivery' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER verify_delivery_reservation AFTER INSERT OR UPDATE ON inv.stock_reservations
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.ref_doc_type = 'DELIVERY_ORDER')
  EXECUTE FUNCTION sales.verify_delivery_reservation();
