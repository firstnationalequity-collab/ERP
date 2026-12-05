-- 0109 (API-06, owner 2026-12-05): controlled-substance register and annual quotas.
--
-- An item is controlled when master.items.is_controlled (set at creation; after DRAFT changed only with a QA countersign,
-- 0011/0098). Each controlled item has an annual quota per calendar year (master.controlled_quotas: quantity in the
-- item's base UoM, the authority's quota / permit reference), kept by the QA Manager (qa.controlled.manage).
-- Purchases count against the quota of the year:
--   received  = posted GRN lines of the item dated in the year (GRN not reversed);
--   open POs  = ordered − received on POs dated in the year that are PENDING_APPROVAL, APPROVED or PARTIALLY_RECEIVED.
-- A PO is refused at submit and at approval when received + other open POs + this PO > quota; a GRN is refused at
-- posting when received + this GRN > quota (an over-receipt beyond the PO); no quota for the year refuses both
-- (CONTROLLED_QUOTA_MISSING). Customer-supplied (toll) material is not purchased and not counted.
-- The register (receipts, issues, balance per lot) is read from the stock ledger (inv.stock_movements); nothing new is
-- stored for it.

CREATE TABLE master.controlled_quotas (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id     BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  item_id        BIGINT        NOT NULL REFERENCES master.items (id) ON DELETE RESTRICT,
  quota_year     INT           NOT NULL CHECK (quota_year BETWEEN 2000 AND 2100),
  quota_qty      NUMERIC(18,4) NOT NULL CHECK (quota_qty > 0),
  authority_ref  TEXT          NOT NULL CHECK (length(btrim(authority_ref)) BETWEEN 1 AND 200),
  notes          TEXT          CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by     BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by     BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, item_id, quota_year)
);
SELECT core.enable_audit('master.controlled_quotas');
SELECT core.enable_touch('master.controlled_quotas');
SELECT core.forbid_delete('master.controlled_quotas');

CREATE FUNCTION master.guard_controlled_quotas() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'qa.controlled.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: controlled-substance quotas are kept by the QA Manager (qa.controlled.manage)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.company_id, NEW.item_id, NEW.quota_year) IS DISTINCT FROM (OLD.company_id, OLD.item_id, OLD.quota_year) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a quota keeps its item and year' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT FROM master.items i WHERE i.id = NEW.item_id AND i.company_id = NEW.company_id AND i.is_controlled) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: quotas are kept for controlled items only' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_controlled_quotas BEFORE INSERT OR UPDATE ON master.controlled_quotas
  FOR EACH ROW EXECUTE FUNCTION master.guard_controlled_quotas();

-- ---------------------------------------------------------------- quota position (the service reads the same figures)
CREATE FUNCTION purch.controlled_position(p_company BIGINT, p_item BIGINT, p_year INT, p_exclude_po BIGINT)
RETURNS TABLE (quota NUMERIC, received NUMERIC, open_po NUMERIC) LANGUAGE sql STABLE AS $$
  SELECT
    (SELECT q.quota_qty FROM master.controlled_quotas q WHERE q.company_id = p_company AND q.item_id = p_item AND q.quota_year = p_year),
    (SELECT coalesce(sum(gl.qty), 0) FROM purch.grn_lines gl JOIN purch.grns g ON g.id = gl.grn_id
      WHERE g.company_id = p_company AND gl.item_id = p_item AND g.status = 'POSTED' AND extract(year FROM g.grn_date) = p_year),
    (SELECT coalesce(sum(greatest(pl.qty - pl.received_qty, 0)), 0) FROM purch.po_lines pl JOIN purch.purchase_orders po ON po.id = pl.po_id
      WHERE po.company_id = p_company AND pl.item_id = p_item AND po.status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_RECEIVED')
        AND extract(year FROM po.po_date) = p_year AND po.id IS DISTINCT FROM p_exclude_po);
$$;

-- A PO is checked when it is submitted and when it is approved.
CREATE FUNCTION purch.guard_controlled_po() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l RECORD;
  p RECORD;
  yr INT := extract(year FROM NEW.po_date);
BEGIN
  FOR l IN
    SELECT pl.item_id, i.code, sum(pl.qty) AS qty FROM purch.po_lines pl JOIN master.items i ON i.id = pl.item_id
     WHERE pl.po_id = NEW.id AND i.is_controlled GROUP BY pl.item_id, i.code
  LOOP
    SELECT * INTO p FROM purch.controlled_position(NEW.company_id, l.item_id, yr, NEW.id);
    IF p.quota IS NULL THEN
      RAISE EXCEPTION 'CONTROLLED_QUOTA_MISSING: % is a controlled substance with no quota for %', l.code, yr USING ERRCODE = 'P0001';
    END IF;
    IF p.received + p.open_po + l.qty > p.quota THEN
      RAISE EXCEPTION 'CONTROLLED_QUOTA_EXCEEDED: % quota % is %; received % + open orders % + this order % exceed it',
        l.code, yr, p.quota, p.received, p.open_po, l.qty USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_controlled_po BEFORE UPDATE OF status ON purch.purchase_orders
  FOR EACH ROW WHEN ((OLD.status = 'DRAFT' AND NEW.status = 'PENDING_APPROVAL') OR (OLD.status = 'PENDING_APPROVAL' AND NEW.status = 'APPROVED'))
  EXECUTE FUNCTION purch.guard_controlled_po();

-- A GRN is checked when it posts.
CREATE FUNCTION purch.guard_controlled_grn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l RECORD;
  p RECORD;
  yr INT := extract(year FROM NEW.grn_date);
BEGIN
  FOR l IN
    SELECT gl.item_id, i.code, sum(gl.qty) AS qty FROM purch.grn_lines gl JOIN master.items i ON i.id = gl.item_id
     WHERE gl.grn_id = NEW.id AND i.is_controlled GROUP BY gl.item_id, i.code
  LOOP
    SELECT * INTO p FROM purch.controlled_position(NEW.company_id, l.item_id, yr, NULL);
    IF p.quota IS NULL THEN
      RAISE EXCEPTION 'CONTROLLED_QUOTA_MISSING: % is a controlled substance with no quota for %', l.code, yr USING ERRCODE = 'P0001';
    END IF;
    IF p.received + l.qty > p.quota THEN
      RAISE EXCEPTION 'CONTROLLED_QUOTA_EXCEEDED: % quota % is %; received % + this receipt % exceed it',
        l.code, yr, p.quota, p.received, l.qty USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_controlled_grn BEFORE UPDATE OF status ON purch.grns
  FOR EACH ROW WHEN (OLD.status = 'DRAFT' AND NEW.status = 'POSTED') EXECUTE FUNCTION purch.guard_controlled_grn();
