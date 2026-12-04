-- 0093_printed_packaging_reconciliation (owner 2026-12-04, PRD-06: printed packaging reconciliation).
--
-- A PM item may be marked printed (labels, cartons, leaflets, printed foil: master.items.is_printed; a GMP field, so a
-- change after DRAFT needs the QA countersign like the other GMP fields, 0011 / 0028 / 0058).
-- For every printed PM material line of a batch, Production reconciles what was issued to the batch:
--   issued = used + destroyed + returned  (in the item's base unit)
-- issued and returned are the batch's issue / return rows of that item (0055), used and destroyed are counted on the
-- floor. The difference may be at most prod.packaging.tolerance_pct (setting) per cent of the issued quantity; outside
-- it the reconciliation names an OPEN deviation of the batch. Rows are append-only: a new row for the same item
-- replaces the earlier one (the newest row counts, like a QC re-test). The checker verifies the output only when every
-- printed item issued to the batch has a reconciliation matching its current issues and returns
-- (PACKAGING_NOT_RECONCILED, service and DB).

-- ---------------------------------------------------------------- printed flag on PM items
ALTER TABLE master.items
  ADD COLUMN is_printed BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT items_printed_pm CHECK (NOT is_printed OR type = 'PM');

-- 0058's countersign rule, with is_printed among the GMP fields.
CREATE OR REPLACE FUNCTION master.require_item_countersign() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  gmp_change BOOLEAN;
  qc_change BOOLEAN;
BEGIN
  IF OLD.status = 'DRAFT' THEN
    RETURN NULL;
  END IF;
  gmp_change := master.is_gmp_item_type(NEW.type)
    AND (NEW.shelf_life_days, NEW.shelf_life_months, NEW.retest_days, NEW.storage_zone, NEW.is_controlled, NEW.is_printed)
        IS DISTINCT FROM (OLD.shelf_life_days, OLD.shelf_life_months, OLD.retest_days, OLD.storage_zone, OLD.is_controlled, OLD.is_printed);
  qc_change := NEW.qc_required IS DISTINCT FROM OLD.qc_required;
  IF (gmp_change OR qc_change)
     AND NOT EXISTS (
       SELECT 1 FROM core.e_signatures s
        WHERE s.record_table = 'master.items' AND s.record_id = NEW.id::text
          AND s.meaning = 'APPROVED' AND s.tx_id = txid_current()
          AND s.user_id <> NEW.updated_by
          AND core.user_holds_key(s.user_id, 'master.item.approve')
     ) THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: changing % of this item needs a QA countersign by another person',
      CASE WHEN qc_change THEN 'whether it needs QC' ELSE 'shelf life, retest period, storage zone, controlled or printed flag' END
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

-- Mirrors the setting prod.packaging.tolerance_pct (modules/production/production.settings.ts).
CREATE FUNCTION prod.packaging_tolerance_pct(p_company BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT (s.value #>> '{}')::numeric FROM core.settings s
                    WHERE s.company_id = p_company AND s.key = 'prod.packaging.tolerance_pct'), 0);
$$;

-- Issued (kind ISSUE) and returned (kind RETURN) quantity of an item for a batch, in the item's base unit.
CREATE FUNCTION prod.batch_item_issued(p_order BIGINT, p_item BIGINT, p_kind TEXT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(mi.qty), 0)
    FROM prod.material_issues mi
    JOIN prod.production_order_lots ol ON ol.id = mi.order_lot_id
    JOIN prod.production_order_materials m ON m.id = ol.material_id
   WHERE mi.order_id = p_order AND m.item_id = p_item AND mi.kind = p_kind;
$$;

-- ---------------------------------------------------------------- reconciliations
CREATE TABLE prod.packaging_reconciliations (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id          BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  item_id           BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  issued_qty        NUMERIC(18,4) NOT NULL CHECK (issued_qty >= 0),
  returned_qty      NUMERIC(18,4) NOT NULL CHECK (returned_qty >= 0),
  used_qty          NUMERIC(18,4) NOT NULL CHECK (used_qty >= 0),
  destroyed_qty     NUMERIC(18,4) NOT NULL CHECK (destroyed_qty >= 0),
  difference_qty    NUMERIC(18,4) NOT NULL,
  tolerance_pct     NUMERIC(9,4)  NOT NULL CHECK (tolerance_pct BETWEEN 0 AND 100),
  within_tolerance  BOOLEAN       NOT NULL,
  deviation_id      BIGINT        REFERENCES qa.deviations (id) ON DELETE RESTRICT,
  notes             TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  esign_id          BIGINT        NOT NULL REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (difference_qty = issued_qty - used_qty - destroyed_qty - returned_qty),
  CHECK (within_tolerance = (abs(difference_qty) <= round(issued_qty * tolerance_pct / 100, 4))),
  -- Outside the tolerance the reconciliation names a deviation; within it, none.
  CHECK (within_tolerance = (deviation_id IS NULL))
);
CREATE INDEX packaging_reconciliations_order_idx ON prod.packaging_reconciliations (order_id, item_id, id);
SELECT core.enable_audit('prod.packaging_reconciliations');
SELECT core.make_append_only('prod.packaging_reconciliations');

-- A reconciliation is for a printed PM material line of an IN_PROCESS batch whose output is not verified yet, with
-- the batch's current issued / returned quantity and the tolerance in force, and an OPEN deviation of the batch.
CREATE FUNCTION prod.guard_packaging_reconciliations() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  d RECORD;
BEGIN
  SELECT id, batch_no, status, company_id INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF o.status IS DISTINCT FROM 'IN_PROCESS' OR o.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: printed packaging is reconciled while the batch is IN_PROCESS' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM prod.production_outputs WHERE order_id = NEW.order_id AND status = 'VERIFIED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the output of batch % is verified; its packaging reconciliation is closed', o.batch_no USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM prod.production_order_materials m JOIN master.items i ON i.id = m.item_id
        WHERE m.order_id = NEW.order_id AND m.item_id = NEW.item_id AND i.type = 'PM' AND i.is_printed) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: only a printed packaging material of the batch is reconciled' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.issued_qty <> prod.batch_item_issued(NEW.order_id, NEW.item_id, 'ISSUE')
     OR NEW.returned_qty <> prod.batch_item_issued(NEW.order_id, NEW.item_id, 'RETURN') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: issued and returned are the batch''s issues and returns of the item' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.tolerance_pct <> prod.packaging_tolerance_pct(NEW.company_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the tolerance is prod.packaging.tolerance_pct' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.deviation_id IS NOT NULL THEN
    SELECT order_id, status, doc_no INTO d FROM qa.deviations WHERE id = NEW.deviation_id;
    IF d.order_id IS DISTINCT FROM NEW.order_id OR d.status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'DEVIATION_NOT_OPEN: deviation % is not an OPEN deviation of this batch', coalesce(d.doc_no, NEW.deviation_id::text)
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_packaging_reconciliations BEFORE INSERT ON prod.packaging_reconciliations
  FOR EACH ROW EXECUTE FUNCTION prod.guard_packaging_reconciliations();

-- ---------------------------------------------------------------- gate on output verification
-- Every printed PM item issued to the batch has a newest reconciliation that matches its current issues and returns.
CREATE FUNCTION prod.assert_packaging_reconciled(p_order BIGINT) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  open_items TEXT;
BEGIN
  SELECT string_agg(i.code, ', ' ORDER BY i.code) INTO open_items
    FROM (SELECT DISTINCT m.item_id FROM prod.production_order_materials m WHERE m.order_id = p_order) x
    JOIN master.items i ON i.id = x.item_id
    LEFT JOIN LATERAL (
      SELECT r.issued_qty, r.returned_qty FROM prod.packaging_reconciliations r
       WHERE r.order_id = p_order AND r.item_id = x.item_id ORDER BY r.id DESC LIMIT 1) r ON true
   WHERE i.type = 'PM' AND i.is_printed
     AND prod.batch_item_issued(p_order, x.item_id, 'ISSUE') > 0
     AND (r.issued_qty IS NULL
          OR r.issued_qty <> prod.batch_item_issued(p_order, x.item_id, 'ISSUE')
          OR r.returned_qty <> prod.batch_item_issued(p_order, x.item_id, 'RETURN'));
  IF open_items IS NOT NULL THEN
    RAISE EXCEPTION 'PACKAGING_NOT_RECONCILED: reconcile the printed packaging (%) before the output is verified', open_items
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION prod.guard_output_packaging() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'VERIFIED' AND OLD.status IS DISTINCT FROM 'VERIFIED' THEN
    PERFORM prod.assert_packaging_reconciled(NEW.order_id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_output_packaging BEFORE UPDATE OF status ON prod.production_outputs
  FOR EACH ROW EXECUTE FUNCTION prod.guard_output_packaging();
