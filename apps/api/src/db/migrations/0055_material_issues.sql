-- 0055 · M6 task 3 · Issue by scan with a dispensing checker; returns from the floor (architecture §4 RELEASED →
-- IN_PROCESS "first material issue posted", §6 "Material issued to batch" / "Material returned from floor", rule 2;
-- owner Q18 checker steps: weighing / dispensing of every material).
--
--   prod.material_issues: one row per issue (kind ISSUE) or return (kind RETURN) of a lot of the batch's lot plan.
--     ISSUE: the Storekeeper scans the lot, weighs and signs (e-signature PERFORMED, inv.movement.post); the row is
--       ISSUED with its stock movement (ISSUE, consuming the batch's reservation) and MATERIAL_ISSUE journal. A different
--       user holding prod.stage.sign verifies the weighing with an e-signature (REVIEWED): ISSUED → VERIFIED. Same user
--       = SEGREGATION_OF_DUTIES, here and in the DB.
--     RETURN: the Storekeeper returns unused material of an issued lot (ISSUE_RETURN + MATERIAL_RETURN), with a
--       reason; status RETURNED (no checker: agent default, verification list).
--   The database keeps production_order_lots.issued_qty = Σ ISSUE − Σ RETURN of the lot plan row, never above the
--   planned quantity and never below zero. Issues only while the batch is RELEASED / IN_PROCESS; returns while
--   IN_PROCESS. Rows are never deleted; after insert only the verification is written.

CREATE TABLE prod.material_issues (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id       BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id         BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  order_lot_id     BIGINT        NOT NULL REFERENCES prod.production_order_lots (id) ON DELETE RESTRICT,
  kind             TEXT          NOT NULL CHECK (kind IN ('ISSUE', 'RETURN')),
  qty              NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  location_id      BIGINT        NOT NULL REFERENCES master.locations (id) ON DELETE RESTRICT,
  movement_id      BIGINT        NOT NULL UNIQUE REFERENCES inv.stock_movements (id) ON DELETE RESTRICT,
  doer_esign_id    BIGINT        REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  reason           TEXT          CHECK (reason IS NULL OR length(trim(reason)) BETWEEN 3 AND 500),
  verified_by      BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  verified_at      TIMESTAMPTZ,
  verify_esign_id  BIGINT        REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  status           TEXT          NOT NULL CHECK (status IN ('ISSUED', 'VERIFIED', 'RETURNED')),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK ((kind = 'ISSUE') = (status IN ('ISSUED', 'VERIFIED'))),
  CHECK (kind = 'RETURN' OR doer_esign_id IS NOT NULL),
  CHECK (kind = 'ISSUE' OR reason IS NOT NULL),
  -- The verification is written, then the status moves (core/transition), in one transaction.
  CHECK (status <> 'VERIFIED' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL AND verify_esign_id IS NOT NULL)),
  CHECK (kind = 'ISSUE' OR verified_by IS NULL),
  CHECK (verified_by IS NULL OR verified_by <> created_by)
);
CREATE INDEX material_issues_order_idx ON prod.material_issues (order_id, id);
CREATE INDEX material_issues_order_lot_idx ON prod.material_issues (order_lot_id);
SELECT core.enable_audit('prod.material_issues');
SELECT core.enable_touch('prod.material_issues');
SELECT core.forbid_delete('prod.material_issues');
SELECT core.require_transition('prod.material_issues');

ALTER TABLE prod.production_order_lots ADD CONSTRAINT production_order_lots_issued_within_plan CHECK (issued_qty <= planned_qty);

CREATE FUNCTION prod.guard_material_issues() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  pl RECORD;
  mv RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.order_id, NEW.order_lot_id, NEW.kind, NEW.qty, NEW.location_id, NEW.movement_id, NEW.doer_esign_id, NEW.reason, NEW.created_by, NEW.company_id)
       IS DISTINCT FROM
       (OLD.order_id, OLD.order_lot_id, OLD.kind, OLD.qty, OLD.location_id, OLD.movement_id, OLD.doer_esign_id, OLD.reason, OLD.created_by, OLD.company_id) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: a posted issue or return is never changed; only its verification is recorded' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.verified_by IS NOT NULL AND NEW.verified_by = NEW.created_by THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the person who dispensed the material does not verify it' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT status, company_id INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF NEW.kind = 'ISSUE' AND o.status NOT IN ('RELEASED', 'IN_PROCESS') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: material is issued to a RELEASED or IN_PROCESS batch (this one is %)', o.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.kind = 'RETURN' AND o.status <> 'IN_PROCESS' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: material is returned from an IN_PROCESS batch (this one is %)', o.status USING ERRCODE = 'P0001';
  END IF;
  SELECT order_id, lot_id INTO pl FROM prod.production_order_lots WHERE id = NEW.order_lot_id;
  IF pl.order_id IS DISTINCT FROM NEW.order_id OR o.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the lot plan row is not this batch''s' USING ERRCODE = 'P0001';
  END IF;
  -- The movement is this batch's, of the planned lot, of the right type and quantity.
  SELECT movement_type, lot_id, qty, ref_doc_type, ref_doc_id, from_location_id, to_location_id INTO mv
    FROM inv.stock_movements WHERE id = NEW.movement_id;
  IF mv.lot_id IS DISTINCT FROM pl.lot_id OR mv.ref_doc_type IS DISTINCT FROM 'PROD_ORDER' OR mv.ref_doc_id IS DISTINCT FROM NEW.order_id
     OR mv.movement_type IS DISTINCT FROM (CASE NEW.kind WHEN 'ISSUE' THEN 'ISSUE' ELSE 'ISSUE_RETURN' END)
     OR abs(mv.qty) IS DISTINCT FROM NEW.qty
     OR COALESCE(mv.from_location_id, mv.to_location_id) IS DISTINCT FROM NEW.location_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the stock movement does not match the issue (lot, batch, type, quantity, location)' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_material_issues BEFORE INSERT OR UPDATE ON prod.material_issues
  FOR EACH ROW EXECUTE FUNCTION prod.guard_material_issues();

-- issued_qty follows the issues and returns (the CHECKs refuse more than planned or less than zero).
CREATE FUNCTION prod.track_issued_qty() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE prod.production_order_lots
     SET issued_qty = issued_qty + (CASE NEW.kind WHEN 'ISSUE' THEN NEW.qty ELSE -NEW.qty END)
   WHERE id = NEW.order_lot_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER track_issued_qty AFTER INSERT ON prod.material_issues
  FOR EACH ROW EXECUTE FUNCTION prod.track_issued_qty();

-- issued_qty of a lot plan row changes only through its issues and returns.
CREATE FUNCTION prod.guard_issued_qty() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.issued_qty IS DISTINCT FROM (
    SELECT COALESCE(sum(CASE kind WHEN 'ISSUE' THEN qty ELSE -qty END), 0) FROM prod.material_issues WHERE order_lot_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a lot plan''s issued quantity changes only through its issues and returns' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER guard_issued_qty AFTER UPDATE OF issued_qty ON prod.production_order_lots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION prod.guard_issued_qty();

-- RELEASED → IN_PROCESS only once material has been issued.
CREATE FUNCTION prod.guard_order_in_process() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'RELEASED' AND NEW.status = 'IN_PROCESS'
     AND NOT EXISTS (SELECT 1 FROM prod.material_issues WHERE order_id = NEW.id AND kind = 'ISSUE') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: batch % starts (IN_PROCESS) with its first material issue', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_order_in_process BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_order_in_process();
