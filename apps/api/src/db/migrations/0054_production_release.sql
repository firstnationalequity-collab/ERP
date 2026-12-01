-- 0054 · M6 task 2 · Batch release: the lot plan and the stock it reserves (architecture §4 PLANNED → RELEASED:
-- "Master formula version APPROVED; every required material has enough APPROVED stock; stock reserved"; rule 2).
--
--   prod.production_order_materials.adjusted_qty: the quantity to dispense (potency-adjusted for API lines, filler
--     compensated), set at release = the sum of its lot plan.
--   prod.production_order_lots: the lot plan of each material line, made at release (FEFO, potency used per lot),
--     each row reserved in inv.stock_reservations (ref PROD_ORDER, the batch). Lots: APPROVED, of the line's item; a
--     CUSTOMER-supplied line (owner 2026-12-01) only the batch's toll customer's lots; every other line only own lots.
--     issued_qty is filled by issues (task 3). Rows are never deleted.
--   PLANNED → RELEASED in the DB: the formula is still APPROVED and every material line has its lot plan summing to
--   its adjusted quantity. RELEASED → CANCELLED (agent default, PENDING OWNER) only while nothing is issued.

ALTER TABLE prod.production_order_materials
  ADD COLUMN adjusted_qty NUMERIC(18,4) CHECK (adjusted_qty > 0);

CREATE TABLE prod.production_order_lots (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id    BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id      BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  material_id   BIGINT        NOT NULL REFERENCES prod.production_order_materials (id) ON DELETE RESTRICT,
  lot_id        BIGINT        NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  planned_qty   NUMERIC(18,4) NOT NULL CHECK (planned_qty > 0),
  potency_pct   NUMERIC(9,4)  CHECK (potency_pct > 0),   -- API lines: the lot's potency used for the plan
  issued_qty    NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (issued_qty >= 0),
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by    BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by    BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (material_id, lot_id)
);
CREATE INDEX production_order_lots_order_idx ON prod.production_order_lots (order_id);
CREATE INDEX production_order_lots_lot_idx ON prod.production_order_lots (lot_id);
SELECT core.enable_audit('prod.production_order_lots');
SELECT core.enable_touch('prod.production_order_lots');
SELECT core.forbid_delete('prod.production_order_lots');

CREATE FUNCTION prod.guard_production_order_lots() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  m RECORD;
  l RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.order_id, NEW.material_id, NEW.lot_id, NEW.planned_qty, NEW.potency_pct, NEW.company_id)
       IS DISTINCT FROM (OLD.order_id, OLD.material_id, OLD.lot_id, OLD.planned_qty, OLD.potency_pct, OLD.company_id) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: a batch''s lot plan is fixed at release' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT status, customer_id, company_id INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF o.status <> 'PLANNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the lot plan is made when the batch is released (it is %)', o.status USING ERRCODE = 'P0001';
  END IF;
  SELECT order_id, item_id, supplied_by, is_api INTO m FROM prod.production_order_materials WHERE id = NEW.material_id;
  IF m.order_id IS DISTINCT FROM NEW.order_id OR o.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the material line is not this batch''s' USING ERRCODE = 'P0001';
  END IF;
  IF m.is_api <> (NEW.potency_pct IS NOT NULL) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an API line''s lot plan carries the potency used, other lines none' USING ERRCODE = 'P0001';
  END IF;
  SELECT lot_no, item_id, status, owner_type, owner_customer_id INTO l FROM inv.lots WHERE id = NEW.lot_id;
  IF l.item_id IS DISTINCT FROM m.item_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % is not of the material line''s item', l.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF l.status <> 'APPROVED' THEN
    RAISE EXCEPTION 'LOT_NOT_APPROVED: lot % is %; only APPROVED lots are planned for a batch', l.lot_no, l.status USING ERRCODE = 'P0001';
  END IF;
  IF m.supplied_by = 'CUSTOMER' THEN
    IF l.owner_customer_id IS DISTINCT FROM o.customer_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: lot % is not the toll customer''s; a customer-supplied line uses only their lots', l.lot_no USING ERRCODE = 'P0001';
    END IF;
  ELSIF l.owner_type <> 'OWN' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % is customer stock; this line uses only Albert''s lots', l.lot_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_order_lots BEFORE INSERT OR UPDATE ON prod.production_order_lots
  FOR EACH ROW EXECUTE FUNCTION prod.guard_production_order_lots();

-- The release conditions, checked again by the database.
CREATE FUNCTION prod.guard_production_order_release() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bad INTEGER;
BEGIN
  IF OLD.status = 'PLANNED' AND NEW.status = 'RELEASED' THEN
    IF NOT EXISTS (SELECT 1 FROM master.master_formulas WHERE id = NEW.formula_id AND status = 'APPROVED') THEN
      RAISE EXCEPTION 'FORMULA_NOT_APPROVED: batch %''s master formula is no longer APPROVED', NEW.batch_no USING ERRCODE = 'P0001';
    END IF;
    SELECT min(m.line_no) INTO bad
      FROM prod.production_order_materials m
     WHERE m.order_id = NEW.id
       AND (m.adjusted_qty IS NULL
            OR m.adjusted_qty IS DISTINCT FROM (SELECT sum(pl.planned_qty) FROM prod.production_order_lots pl WHERE pl.material_id = m.id));
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION 'MATERIAL_NOT_AVAILABLE: batch % line % has no complete lot plan of APPROVED stock', NEW.batch_no, bad USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'RELEASED' AND NEW.status = 'CANCELLED'
     AND EXISTS (SELECT 1 FROM prod.production_order_lots WHERE order_id = NEW.id AND issued_qty > 0) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: batch % has material issued; it is not cancelled', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_order_release BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_production_order_release();
