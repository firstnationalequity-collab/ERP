-- 0057 · M6 task 5 · Output / yield with a doer and a checker (architecture §4 "(new) → QUARANTINE", §6 FG output,
-- §7.7 "output/yield has a doer and a checker"; owner 2026-11-18 Option A and Q8; owner 2026-12-01 DISPENSING_NOT_VERIFIED).
--
--   master.master_formulas.yield_min_pct / yield_max_pct: the product's yield range on the formula version (approved
--     with it, copied to new versions, fixed after DRAFT). A batch is released only when its formula has one
--     (YIELD_RANGE_REQUIRED, decisions 2026-12-01 "yield range on the formula version").
--   prod.production_outputs: the output / yield entry of a batch.
--     Doer (prod.stage.sign, e-signature PERFORMED) records the quantity in the FG item's base unit, the FG location
--     and the manufacturing date, once every stage is signed and every issue verified: SIGNED. Nothing is created.
--     The yield is computed: quantity ÷ theoretical output (batch size in the FG base unit) × 100, 4 decimals,
--     with the formula's range copied beside it and whether it is in range (out of range: deviation before close).
--     Checker (prod.output.verify, a different user, e-signature REVIEWED): VERIFIED. That transaction creates the FG
--     lot (lot no = batch no, QUARANTINE, expiry = mfg date + the item's shelf life) at the provisional value of the
--     materials issued so far, posts OUTPUT + FG_OUTPUT and opens the QC sample request.
--     Or REJECTED (meaning REJECTED, the signature's reason); the doer records it again.
--   One open entry (SIGNED / VERIFIED) per batch.

-- ---------------------------------------------------------------- yield range on the formula version

ALTER TABLE master.master_formulas
  ADD COLUMN yield_min_pct NUMERIC(9,4),
  ADD COLUMN yield_max_pct NUMERIC(9,4),
  ADD CONSTRAINT master_formulas_yield_range CHECK (
    (yield_min_pct IS NULL) = (yield_max_pct IS NULL)
    AND (yield_min_pct IS NULL OR (yield_min_pct > 0 AND yield_min_pct <= yield_max_pct AND yield_max_pct <= 200)));

-- 0008's guard, with the yield range among the fields fixed after DRAFT.
CREATE OR REPLACE FUNCTION master.guard_formula() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n_lines INTEGER;
  n_api INTEGER;
  n_filler INTEGER;
BEGIN
  IF OLD.status <> 'DRAFT'
     AND (NEW.product_id, NEW.version, NEW.batch_size, NEW.batch_uom_id, NEW.notes, NEW.yield_min_pct, NEW.yield_max_pct)
         IS DISTINCT FROM (OLD.product_id, OLD.version, OLD.batch_size, OLD.batch_uom_id, OLD.notes, OLD.yield_min_pct, OLD.yield_max_pct) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: master formula % v% is % and cannot be edited; create a new version',
      OLD.product_id, OLD.version, OLD.status USING ERRCODE = 'P0001';
  END IF;
  -- Leaving DRAFT: the formula must be complete. One filler line when there are API lines.
  IF OLD.status = 'DRAFT' AND NEW.status IN ('PENDING_APPROVAL', 'APPROVED') THEN
    SELECT count(*), count(*) FILTER (WHERE is_api), count(*) FILTER (WHERE is_filler)
      INTO n_lines, n_api, n_filler
      FROM master.master_formula_lines WHERE formula_id = NEW.id;
    IF n_lines = 0 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a master formula needs at least one line' USING ERRCODE = 'P0001';
    END IF;
    IF n_api > 0 AND n_filler <> 1 THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a formula with API lines needs exactly one filler line' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A batch is released only when its formula gives the yield range its output is judged by.
CREATE FUNCTION prod.guard_order_yield_range() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'PLANNED' AND NEW.status = 'RELEASED'
     AND NOT EXISTS (SELECT 1 FROM master.master_formulas f WHERE f.id = NEW.formula_id AND f.yield_min_pct IS NOT NULL) THEN
    RAISE EXCEPTION 'YIELD_RANGE_REQUIRED: the master formula of batch % has no yield range; approve a version with one', NEW.batch_no
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
-- Fires after guard_production_order_routing (name order).
CREATE TRIGGER guard_production_order_yield BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_order_yield_range();

-- ---------------------------------------------------------------- output / yield

CREATE TABLE prod.production_outputs (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id      BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id        BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  item_id         BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  qty             NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  location_id     BIGINT        NOT NULL REFERENCES master.locations (id) ON DELETE RESTRICT,
  mfg_date        DATE          NOT NULL,
  expiry_date     DATE          NOT NULL,
  theoretical_qty NUMERIC(18,4) NOT NULL CHECK (theoretical_qty > 0),
  yield_pct       NUMERIC(9,4)  NOT NULL,
  yield_min_pct   NUMERIC(9,4)  NOT NULL,
  yield_max_pct   NUMERIC(9,4)  NOT NULL,
  yield_in_range  BOOLEAN       NOT NULL,
  notes           TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  doer_esign_id   BIGINT        NOT NULL REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  status          TEXT          NOT NULL CHECK (status IN ('SIGNED', 'VERIFIED', 'REJECTED')),
  checked_by      BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  checked_at      TIMESTAMPTZ,
  check_esign_id  BIGINT        REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  reject_reason   TEXT          CHECK (reject_reason IS NULL OR length(trim(reject_reason)) BETWEEN 3 AND 500),
  lot_id          BIGINT        REFERENCES inv.lots (id) ON DELETE RESTRICT,
  movement_id     BIGINT        REFERENCES inv.stock_movements (id) ON DELETE RESTRICT,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (expiry_date > mfg_date),
  -- The yield is the quantity over the theoretical output, and judged against the copied range.
  CHECK (yield_pct = round(qty / theoretical_qty * 100, 4)),
  CHECK (yield_in_range = (yield_pct BETWEEN yield_min_pct AND yield_max_pct)),
  CHECK ((status = 'SIGNED') = (checked_by IS NULL)),
  CHECK (status = 'SIGNED' OR (checked_at IS NOT NULL AND check_esign_id IS NOT NULL)),
  CHECK ((status = 'REJECTED') = (reject_reason IS NOT NULL)),
  CHECK ((status = 'VERIFIED') = (lot_id IS NOT NULL AND movement_id IS NOT NULL)),
  CHECK (checked_by IS NULL OR checked_by <> created_by)
);
CREATE UNIQUE INDEX production_outputs_open_uq ON prod.production_outputs (order_id) WHERE status IN ('SIGNED', 'VERIFIED');
CREATE INDEX production_outputs_order_idx ON prod.production_outputs (order_id, id);
CREATE INDEX production_outputs_lot_idx ON prod.production_outputs (lot_id);
SELECT core.enable_audit('prod.production_outputs');
SELECT core.enable_touch('prod.production_outputs');
SELECT core.forbid_delete('prod.production_outputs');
SELECT core.require_transition('prod.production_outputs');

CREATE FUNCTION prod.guard_production_outputs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  f RECORD;
  pending INTEGER;
  lot RECORD;
  mv RECORD;
BEGIN
  SELECT p.status, p.batch_no, p.company_id, p.formula_id, p.customer_id, pr.item_id
    INTO o FROM prod.production_orders p JOIN master.products pr ON pr.id = p.product_id WHERE p.id = NEW.order_id;
  IF TG_OP = 'INSERT' THEN
    IF o.company_id IS DISTINCT FROM NEW.company_id OR o.item_id IS DISTINCT FROM NEW.item_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the output is the batch''s own product' USING ERRCODE = 'P0001';
    END IF;
    IF o.status <> 'IN_PROCESS' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: batch % is %; output is recorded while it is IN_PROCESS', o.batch_no, o.status USING ERRCODE = 'P0001';
    END IF;
    SELECT min(stage_no) INTO pending FROM prod.batch_stages WHERE order_id = NEW.order_id AND status <> 'SIGNED';
    IF pending IS NOT NULL THEN
      RAISE EXCEPTION 'STAGE_OUT_OF_ORDER: sign stage % before recording the output', pending USING ERRCODE = 'P0001';
    END IF;
    PERFORM prod.assert_dispensing_verified(NEW.order_id);
    SELECT yield_min_pct, yield_max_pct INTO f FROM master.master_formulas WHERE id = o.formula_id;
    IF (NEW.yield_min_pct, NEW.yield_max_pct) IS DISTINCT FROM (f.yield_min_pct, f.yield_max_pct) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the yield range is the batch formula''s' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status <> 'SIGNED' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: an output entry starts SIGNED' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only the check is recorded, once.
  IF (NEW.order_id, NEW.item_id, NEW.qty, NEW.location_id, NEW.mfg_date, NEW.expiry_date, NEW.theoretical_qty, NEW.yield_pct,
      NEW.yield_min_pct, NEW.yield_max_pct, NEW.yield_in_range, NEW.notes, NEW.doer_esign_id, NEW.created_by, NEW.company_id)
     IS DISTINCT FROM
     (OLD.order_id, OLD.item_id, OLD.qty, OLD.location_id, OLD.mfg_date, OLD.expiry_date, OLD.theoretical_qty, OLD.yield_pct,
      OLD.yield_min_pct, OLD.yield_max_pct, OLD.yield_in_range, OLD.notes, OLD.doer_esign_id, OLD.created_by, OLD.company_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: an output entry is never changed; only its check is recorded' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'SIGNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: this output entry is already %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.checked_by IS NOT NULL AND NEW.checked_by = NEW.created_by THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the person who recorded the output does not verify it' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'VERIFIED' THEN
    IF o.status <> 'IN_PROCESS' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: batch % is %; output is verified while it is IN_PROCESS', o.batch_no, o.status USING ERRCODE = 'P0001';
    END IF;
    PERFORM prod.assert_dispensing_verified(NEW.order_id);
    -- The FG lot is the batch's: its product, its batch number, its owner, made by production.
    SELECT item_id, lot_no, source, owner_customer_id INTO lot FROM inv.lots WHERE id = NEW.lot_id;
    IF (lot.item_id, lot.lot_no, lot.source) IS DISTINCT FROM (NEW.item_id, o.batch_no, 'PRODUCTION_OUTPUT')
       OR lot.owner_customer_id IS DISTINCT FROM o.customer_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the FG lot of batch % is the batch''s own production lot', o.batch_no USING ERRCODE = 'P0001';
    END IF;
    SELECT movement_type, lot_id, qty, to_location_id, ref_doc_type, ref_doc_id INTO mv FROM inv.stock_movements WHERE id = NEW.movement_id;
    IF (mv.movement_type, mv.lot_id, mv.qty, mv.to_location_id, mv.ref_doc_type, mv.ref_doc_id)
       IS DISTINCT FROM ('OUTPUT', NEW.lot_id, NEW.qty, NEW.location_id, 'PROD_ORDER', NEW.order_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the output movement books this entry''s quantity into its lot and location' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_outputs BEFORE INSERT OR UPDATE ON prod.production_outputs
  FOR EACH ROW EXECUTE FUNCTION prod.guard_production_outputs();
