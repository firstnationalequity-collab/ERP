-- 0052 · M6 task 1 · Production orders (batches) and their material requirement.
-- (architecture §4 "Production order / batch", §5 Production, §6 "Potency-adjusted API quantity", §7.7; build-plan M6.)
--
--   prod.production_orders: one batch. batch_no from number series BATCH (AP26-0001). The order takes the product's
--     APPROVED master formula at creation; batch_size in the formula's batch unit (theoretical quantities scale by
--     batch_size ÷ formula batch size). customer_id = the product's toll customer (copied; checked here).
--     Status (core/transition): PLANNED → RELEASED → IN_PROCESS → AWAITING_QA → RELEASED_FOR_SALE / REJECTED;
--     PLANNED → CANCELLED. After PLANNED the header is fixed; only the status (and its stamps) move.
--   prod.production_order_materials: one row per formula line, the theoretical quantity in the material's base unit
--     (rounded half-up to 4 decimals) and the formula line's API / filler / assay-basis flags, copied at creation and
--     re-written only while the order is PLANNED. The potency-adjusted quantity per lot is planned at release (task 2).

CREATE TABLE prod.production_orders (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  batch_no            TEXT          NOT NULL CHECK (length(trim(batch_no)) BETWEEN 1 AND 30),
  product_id          BIGINT        NOT NULL REFERENCES master.products (id) ON DELETE RESTRICT,
  formula_id          BIGINT        NOT NULL REFERENCES master.master_formulas (id) ON DELETE RESTRICT,
  batch_size          NUMERIC(18,4) NOT NULL CHECK (batch_size > 0),
  batch_uom_id        BIGINT        NOT NULL REFERENCES master.uoms (id) ON DELETE RESTRICT,
  planned_date        DATE          NOT NULL,
  customer_id         BIGINT        REFERENCES master.customers (id) ON DELETE RESTRICT,
  sales_order_line_id BIGINT        REFERENCES sales.sales_order_lines (id) ON DELETE RESTRICT,
  notes               TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  released_by         BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  released_at         TIMESTAMPTZ,
  status              TEXT          NOT NULL CHECK (status IN (
                        'PLANNED', 'RELEASED', 'IN_PROCESS', 'AWAITING_QA', 'RELEASED_FOR_SALE', 'REJECTED', 'CANCELLED')),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, batch_no),
  CHECK (status IN ('PLANNED', 'CANCELLED') OR (released_by IS NOT NULL AND released_at IS NOT NULL))
);
CREATE INDEX production_orders_product_idx ON prod.production_orders (product_id, status);
CREATE INDEX production_orders_status_idx ON prod.production_orders (company_id, status, planned_date);
SELECT core.enable_audit('prod.production_orders');
SELECT core.enable_touch('prod.production_orders');
SELECT core.forbid_delete('prod.production_orders');
SELECT core.require_transition('prod.production_orders');

-- Journal lines name their production order (column made in 0012, foreign key now that the table exists).
ALTER TABLE fin.journal_lines
  ADD CONSTRAINT journal_lines_production_order_fk FOREIGN KEY (production_order_id) REFERENCES prod.production_orders (id) ON DELETE RESTRICT;

CREATE TABLE prod.production_order_materials (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id          BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  line_no           INTEGER       NOT NULL CHECK (line_no >= 1),
  formula_line_id   BIGINT        NOT NULL REFERENCES master.master_formula_lines (id) ON DELETE RESTRICT,
  item_id           BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  uom_id            BIGINT        NOT NULL REFERENCES master.uoms (id) ON DELETE RESTRICT,  -- the item's base unit
  theoretical_qty   NUMERIC(18,4) NOT NULL CHECK (theoretical_qty > 0),
  is_api            BOOLEAN       NOT NULL,
  is_filler         BOOLEAN       NOT NULL,
  assay_basis       TEXT          CHECK (assay_basis IN ('AS_IS', 'DRIED')),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (order_id, line_no),
  UNIQUE (order_id, formula_line_id),
  CHECK (NOT (is_api AND is_filler)),
  CHECK (is_api = (assay_basis IS NOT NULL))
);
SELECT core.enable_audit('prod.production_order_materials');
SELECT core.enable_touch('prod.production_order_materials');

-- The order: its formula is the product's APPROVED one at creation, in the formula's batch unit; the toll customer
-- is the product's; a linked sales order line sells this product. After PLANNED the header is fixed.
CREATE FUNCTION prod.guard_production_orders() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  f RECORD;
  p RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status <> 'PLANNED'
     AND (NEW.batch_no, NEW.product_id, NEW.formula_id, NEW.batch_size, NEW.batch_uom_id, NEW.planned_date, NEW.customer_id,
          NEW.sales_order_line_id, NEW.notes, NEW.company_id)
         IS DISTINCT FROM
         (OLD.batch_no, OLD.product_id, OLD.formula_id, OLD.batch_size, OLD.batch_uom_id, OLD.planned_date, OLD.customer_id,
          OLD.sales_order_line_id, OLD.notes, OLD.company_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: batch % is % and cannot be edited', OLD.batch_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.batch_no, NEW.product_id) IS DISTINCT FROM (OLD.batch_no, OLD.product_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a batch keeps its number and product' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.formula_id IS DISTINCT FROM OLD.formula_id OR NEW.batch_uom_id IS DISTINCT FROM OLD.batch_uom_id
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id OR NEW.sales_order_line_id IS DISTINCT FROM OLD.sales_order_line_id THEN
    SELECT mf.product_id, mf.status, mf.batch_uom_id, mf.company_id INTO f FROM master.master_formulas mf WHERE mf.id = NEW.formula_id;
    IF f.product_id IS DISTINCT FROM NEW.product_id OR f.company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the formula is not this product''s' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status = 'PLANNED' AND f.status <> 'APPROVED' THEN
      RAISE EXCEPTION 'FORMULA_NOT_APPROVED: batch % needs the product''s APPROVED master formula (this one is %)', NEW.batch_no, f.status
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.batch_uom_id IS DISTINCT FROM f.batch_uom_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the batch size is in the formula''s batch unit' USING ERRCODE = 'P0001';
    END IF;
    SELECT pr.customer_id, pr.item_id INTO p FROM master.products pr WHERE pr.id = NEW.product_id;
    IF NEW.customer_id IS DISTINCT FROM p.customer_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a batch''s customer is its product''s toll customer' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.sales_order_line_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sales.sales_order_lines l WHERE l.id = NEW.sales_order_line_id AND l.item_id = p.item_id AND l.company_id = NEW.company_id
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the sales order line does not sell this product' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_orders BEFORE INSERT OR UPDATE ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_production_orders();

-- Material lines follow the order's formula and change only while the order is PLANNED.
CREATE FUNCTION prod.guard_production_order_materials() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  fl RECORD;
  r prod.production_order_materials;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT status, formula_id, company_id INTO o FROM prod.production_orders WHERE id = r.order_id;
  IF o.status <> 'PLANNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the batch is % and its materials are fixed', o.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.order_id <> NEW.order_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a material line keeps its batch' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT formula_id, item_id, is_api, is_filler, assay_basis INTO fl FROM master.master_formula_lines WHERE id = NEW.formula_line_id;
    IF fl.formula_id IS DISTINCT FROM o.formula_id OR NEW.company_id IS DISTINCT FROM o.company_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the material line is not from the batch''s formula' USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.item_id, NEW.is_api, NEW.is_filler, NEW.assay_basis) IS DISTINCT FROM (fl.item_id, fl.is_api, fl.is_filler, fl.assay_basis) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the material line must copy its formula line (item, API, filler, assay basis)' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM master.items i WHERE i.id = NEW.item_id AND i.base_uom_id = NEW.uom_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a material line is in the item''s base unit' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER guard_production_order_materials BEFORE INSERT OR UPDATE OR DELETE ON prod.production_order_materials
  FOR EACH ROW EXECUTE FUNCTION prod.guard_production_order_materials();
