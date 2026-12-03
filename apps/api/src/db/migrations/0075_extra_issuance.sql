-- 0075 (core enhancement 2, owner 03-12-2026): extra issuance to a batch.
--
-- When a batch needs more of a material than its lot plan holds (spillage, rejected weighing, yield top-up), the
-- Storekeeper issues an "extra issue": a new lot-plan row marked is_extra for that material line, created only while
-- the batch is RELEASED / IN_PROCESS, with a reason and the Production Manager's e-signature (APPROVED, key
-- prod.extra_issue.approve, a different person from the Storekeeper), and issued in full in the same transaction by a
-- normal ISSUE (APPROVED lot, expiry / retest at use, FEFO, dispensing checker, MATERIAL_ISSUE journal). Only the plan
-- limit is bypassed; everything downstream (returns, checker, batch close, cost, BMR, traceability) reads the plan row.

ALTER TABLE prod.production_order_lots
  ADD COLUMN is_extra       BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN extra_reason   TEXT,
  ADD COLUMN extra_esign_id BIGINT REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  ADD CONSTRAINT production_order_lots_extra CHECK (
    is_extra = (extra_esign_id IS NOT NULL)
    AND is_extra = (extra_reason IS NOT NULL)
    AND (extra_reason IS NULL OR length(trim(extra_reason)) BETWEEN 3 AND 500));

-- A lot appears once in a line's release plan; extra issues of the same lot add rows.
ALTER TABLE prod.production_order_lots DROP CONSTRAINT production_order_lots_material_id_lot_id_key;
CREATE UNIQUE INDEX production_order_lots_planned_uq ON prod.production_order_lots (material_id, lot_id) WHERE NOT is_extra;
CREATE INDEX production_order_lots_extra_idx ON prod.production_order_lots (order_id) WHERE is_extra;

CREATE OR REPLACE FUNCTION prod.guard_production_order_lots() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  m RECORD;
  l RECORD;
  s RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.order_id, NEW.material_id, NEW.lot_id, NEW.planned_qty, NEW.potency_pct, NEW.company_id, NEW.is_extra, NEW.extra_reason, NEW.extra_esign_id)
       IS DISTINCT FROM
       (OLD.order_id, OLD.material_id, OLD.lot_id, OLD.planned_qty, OLD.potency_pct, OLD.company_id, OLD.is_extra, OLD.extra_reason, OLD.extra_esign_id) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: a batch''s lot plan is fixed at release' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT status, customer_id, company_id INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF NOT NEW.is_extra AND o.status <> 'PLANNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the lot plan is made when the batch is released (it is %)', o.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.is_extra THEN
    IF o.status NOT IN ('RELEASED', 'IN_PROCESS') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an extra issue goes to a RELEASED or IN_PROCESS batch (this one is %)', o.status USING ERRCODE = 'P0001';
    END IF;
    SELECT user_id, meaning, record_table, record_id INTO s FROM core.e_signatures WHERE id = NEW.extra_esign_id;
    IF s.meaning IS DISTINCT FROM 'APPROVED' OR s.record_table IS DISTINCT FROM 'prod.production_orders' OR s.record_id IS DISTINCT FROM NEW.order_id::text THEN
      RAISE EXCEPTION 'ESIGN_REQUIRED: an extra issue needs the Production Manager''s APPROVED e-signature on this batch' USING ERRCODE = 'P0001';
    END IF;
    IF NOT core.user_holds_key(s.user_id, 'prod.extra_issue.approve') THEN
      RAISE EXCEPTION 'FORBIDDEN: the signer does not hold prod.extra_issue.approve' USING ERRCODE = 'P0001';
    END IF;
    IF s.user_id = core.current_user_id() THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the person who dispenses does not authorise their own extra issue' USING ERRCODE = 'P0001';
    END IF;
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

-- An extra plan row exists only for the issue it authorises: fully issued in the transaction that creates it.
CREATE FUNCTION prod.require_extra_issued() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_extra AND (
       SELECT coalesce(sum(qty), 0) FROM prod.material_issues WHERE order_lot_id = NEW.id AND kind = 'ISSUE'
     ) IS DISTINCT FROM NEW.planned_qty THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an extra issue is issued in full when it is authorised' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER require_extra_issued AFTER INSERT ON prod.production_order_lots
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION prod.require_extra_issued();
