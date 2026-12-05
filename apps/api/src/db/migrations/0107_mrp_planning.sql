-- 0107 (PLN-01, PLN-03, PLN-04; owner 2026-12-05): planning / MRP.
--
-- Demand = confirmed sales orders (open quantity by requested delivery date) and an optional forecast per product per
-- month (prod.demand_forecasts, Planner: prod.plan.manage); per month the larger of the two counts. A plan
-- (prod.mrp_plans) is a read-only snapshot: per product the FG demand netted against released FG stock, FG still in
-- quality control and open batches, giving planned batches of the APPROVED formula; per material the exploded need
-- (planned batches + PLANNED orders) netted separately against free APPROVED stock, stock in QUARANTINE / UNDER_TEST,
-- open POs, open requisitions and, for toll lines, the customer's own stock; the shortfall with its needed-by date.
-- Nothing posts: from a plan the Planner creates DRAFT requisitions (one per plan, with the requesting department)
-- and PLANNED production orders, which then follow their normal flows. A plan line is actioned at most once.

-- ---------------------------------------------------------------- forecasts
CREATE TABLE prod.demand_forecasts (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id  BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  product_id  BIGINT        NOT NULL REFERENCES master.products (id) ON DELETE RESTRICT,
  month       DATE          NOT NULL CHECK (extract(day FROM month) = 1),
  qty         NUMERIC(18,4) NOT NULL CHECK (qty >= 0 AND qty <> 'NaN'::numeric),
  notes       TEXT          CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by  BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by  BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, product_id, month)
);
SELECT core.enable_audit('prod.demand_forecasts');
SELECT core.enable_touch('prod.demand_forecasts');
SELECT core.forbid_delete('prod.demand_forecasts');

CREATE FUNCTION prod.guard_demand_forecasts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'prod.plan.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: forecasts are kept by the Planner (prod.plan.manage)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.company_id, NEW.product_id, NEW.month) IS DISTINCT FROM (OLD.company_id, OLD.product_id, OLD.month) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a forecast keeps its product and month; change its quantity' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.month < date_trunc('month', core.today())::date THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a forecast is entered for the current or a later month' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT FROM master.products p WHERE p.id = NEW.product_id AND p.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: forecast product not found' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_demand_forecasts BEFORE INSERT OR UPDATE ON prod.demand_forecasts
  FOR EACH ROW EXECUTE FUNCTION prod.guard_demand_forecasts();

-- ---------------------------------------------------------------- plans (snapshots)
CREATE TABLE prod.mrp_plans (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no        TEXT        NOT NULL,
  plan_date     DATE        NOT NULL,
  horizon_from  DATE        NOT NULL CHECK (extract(day FROM horizon_from) = 1),
  horizon_to    DATE        NOT NULL,
  lead_days     INTEGER     NOT NULL CHECK (lead_days BETWEEN 0 AND 365),
  notes         TEXT        CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  pr_id         BIGINT      REFERENCES purch.purchase_requisitions (id) ON DELETE RESTRICT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  CHECK (horizon_to > horizon_from)
);
SELECT core.enable_audit('prod.mrp_plans');
SELECT core.enable_touch('prod.mrp_plans');
SELECT core.forbid_delete('prod.mrp_plans');

CREATE TABLE prod.mrp_plan_products (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  plan_id           BIGINT        NOT NULL REFERENCES prod.mrp_plans (id) ON DELETE RESTRICT,
  product_id        BIGINT        NOT NULL REFERENCES master.products (id) ON DELETE RESTRICT,
  formula_id        BIGINT        REFERENCES master.master_formulas (id) ON DELETE RESTRICT,
  order_demand      NUMERIC(18,4) NOT NULL CHECK (order_demand >= 0),
  forecast_demand   NUMERIC(18,4) NOT NULL CHECK (forecast_demand >= 0),
  demand            NUMERIC(18,4) NOT NULL CHECK (demand >= 0),
  released_stock    NUMERIC(18,4) NOT NULL CHECK (released_stock >= 0),
  pending_stock     NUMERIC(18,4) NOT NULL CHECK (pending_stock >= 0),
  open_batches      NUMERIC(18,4) NOT NULL CHECK (open_batches >= 0),
  net_requirement   NUMERIC(18,4) NOT NULL CHECK (net_requirement >= 0),
  batch_output      NUMERIC(18,4) CHECK (batch_output > 0),
  planned_batches   INTEGER       NOT NULL CHECK (planned_batches BETWEEN 0 AND 500),
  needed_by         DATE,
  planned_date      DATE,
  problem           TEXT,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (plan_id, product_id),
  CHECK (demand >= order_demand AND demand >= forecast_demand),
  CHECK (planned_batches = 0 OR (formula_id IS NOT NULL AND batch_output IS NOT NULL AND planned_date IS NOT NULL))
);
SELECT core.enable_audit('prod.mrp_plan_products');
SELECT core.enable_touch('prod.mrp_plan_products');
SELECT core.forbid_delete('prod.mrp_plan_products');

CREATE TABLE prod.mrp_plan_materials (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id         BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  plan_id            BIGINT        NOT NULL REFERENCES prod.mrp_plans (id) ON DELETE RESTRICT,
  item_id            BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  -- NULL = Albert's material; a customer = a toll line that customer supplies (netted only against its own stock).
  supplier_customer_id BIGINT      REFERENCES master.customers (id) ON DELETE RESTRICT,
  gross_qty          NUMERIC(18,4) NOT NULL CHECK (gross_qty > 0),
  approved_qty       NUMERIC(18,4) NOT NULL CHECK (approved_qty >= 0),
  quarantine_qty     NUMERIC(18,4) NOT NULL CHECK (quarantine_qty >= 0),
  open_po_qty        NUMERIC(18,4) NOT NULL CHECK (open_po_qty >= 0),
  open_pr_qty        NUMERIC(18,4) NOT NULL CHECK (open_pr_qty >= 0),
  customer_stock_qty NUMERIC(18,4) NOT NULL CHECK (customer_stock_qty >= 0),
  shortfall_qty      NUMERIC(18,4) NOT NULL CHECK (shortfall_qty >= 0),
  needed_by          DATE,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by         BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by         BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE NULLS NOT DISTINCT (plan_id, item_id, supplier_customer_id),
  -- Own lines net against own stock, POs and requisitions; toll lines only against the customer's stock.
  CHECK (supplier_customer_id IS NULL OR (approved_qty = 0 AND quarantine_qty = 0 AND open_po_qty = 0 AND open_pr_qty = 0)),
  CHECK (supplier_customer_id IS NOT NULL OR customer_stock_qty = 0),
  CHECK (shortfall_qty = greatest(gross_qty - approved_qty - quarantine_qty - open_po_qty - open_pr_qty - customer_stock_qty, 0)),
  CHECK ((shortfall_qty > 0) = (needed_by IS NOT NULL))
);
SELECT core.enable_audit('prod.mrp_plan_materials');
SELECT core.enable_touch('prod.mrp_plan_materials');
SELECT core.forbid_delete('prod.mrp_plan_materials');

-- Production orders created from a plan line (at most planned_batches of them).
CREATE TABLE prod.mrp_plan_orders (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  plan_product_id     BIGINT      NOT NULL REFERENCES prod.mrp_plan_products (id) ON DELETE RESTRICT,
  production_order_id BIGINT      NOT NULL UNIQUE REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by          BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT
);
CREATE INDEX mrp_plan_orders_product_idx ON prod.mrp_plan_orders (plan_product_id);
SELECT core.enable_audit('prod.mrp_plan_orders');
SELECT core.forbid_delete('prod.mrp_plan_orders');

-- Plans are written by the Planner; once written a plan line never changes. The only later change is the plan's
-- requisition link, set once (NULL → a DRAFT requisition created from it).
CREATE FUNCTION prod.guard_mrp_plan_rows() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'prod.plan.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: plans are made by the Planner (prod.plan.manage)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a plan is a snapshot and never changes; make a new plan' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION prod.guard_mrp_plans() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'prod.plan.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: plans are made by the Planner (prod.plan.manage)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND NOT (OLD.pr_id IS NULL AND NEW.pr_id IS NOT NULL
       AND (to_jsonb(NEW) - ARRAY['pr_id', 'updated_at', 'updated_by']) = (to_jsonb(OLD) - ARRAY['pr_id', 'updated_at', 'updated_by'])) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a plan is a snapshot and never changes; make a new plan' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_mrp_plans BEFORE INSERT OR UPDATE ON prod.mrp_plans FOR EACH ROW EXECUTE FUNCTION prod.guard_mrp_plans();
CREATE TRIGGER guard_mrp_plan_products BEFORE INSERT OR UPDATE ON prod.mrp_plan_products FOR EACH ROW EXECUTE FUNCTION prod.guard_mrp_plan_rows();
CREATE TRIGGER guard_mrp_plan_materials BEFORE INSERT OR UPDATE ON prod.mrp_plan_materials FOR EACH ROW EXECUTE FUNCTION prod.guard_mrp_plan_rows();

-- The requisition named on a plan is a DRAFT requisition created by the same person at that moment.
CREATE FUNCTION prod.guard_mrp_plan_pr() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM purch.purchase_requisitions r
                  WHERE r.id = NEW.pr_id AND r.company_id = NEW.company_id AND r.status = 'DRAFT' AND r.created_by = core.current_user_id()) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a plan names only the DRAFT requisition its Planner created from it' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_mrp_plan_pr BEFORE UPDATE OF pr_id ON prod.mrp_plans FOR EACH ROW WHEN (NEW.pr_id IS NOT NULL)
  EXECUTE FUNCTION prod.guard_mrp_plan_pr();

-- A plan line's orders: PLANNED batches of that product, created by the Planner, never more than the plan's batches.
CREATE FUNCTION prod.guard_mrp_plan_orders() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line prod.mrp_plan_products%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a plan''s order link never changes' USING ERRCODE = 'P0001';
  END IF;
  IF NOT core.user_holds_key(core.current_user_id(), 'prod.plan.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: plans are actioned by the Planner (prod.plan.manage)' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO line FROM prod.mrp_plan_products WHERE id = NEW.plan_product_id FOR UPDATE;
  IF NOT EXISTS (SELECT FROM prod.production_orders o WHERE o.id = NEW.production_order_id AND o.company_id = NEW.company_id
                    AND o.product_id = line.product_id AND o.status = 'PLANNED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a plan line links only PLANNED batches of its product' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM prod.mrp_plan_orders WHERE plan_product_id = NEW.plan_product_id) >= line.planned_batches THEN
    RAISE EXCEPTION 'PLAN_ALREADY_ACTIONED: plan line already has its % planned batch(es)', line.planned_batches USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_mrp_plan_orders BEFORE INSERT OR UPDATE ON prod.mrp_plan_orders FOR EACH ROW EXECUTE FUNCTION prod.guard_mrp_plan_orders();
