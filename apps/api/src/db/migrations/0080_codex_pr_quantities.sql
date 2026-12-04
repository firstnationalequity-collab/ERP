ALTER TABLE purch.po_lines DROP CONSTRAINT po_lines_pr_line_id_key;
CREATE INDEX po_lines_pr_line_idx ON purch.po_lines(pr_line_id) WHERE pr_line_id IS NOT NULL;
CREATE UNIQUE INDEX po_one_line_per_requisition_line ON purch.po_lines(po_id, pr_line_id) WHERE pr_line_id IS NOT NULL;

ALTER TABLE purch.purchase_orders ADD COLUMN no_pr_reason TEXT
  CHECK (no_pr_reason IS NULL OR length(btrim(no_pr_reason)) BETWEEN 3 AND 500);

CREATE TABLE purch.pr_excess_authorizations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  pr_line_id BIGINT NOT NULL REFERENCES purch.pr_lines(id),
  qty NUMERIC(18,4) NOT NULL CHECK (qty > 0 AND qty <> 'NaN'::numeric),
  esign_id BIGINT NOT NULL UNIQUE REFERENCES core.e_signatures(id),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id)
);
CREATE INDEX pr_excess_authorizations_line_idx ON purch.pr_excess_authorizations(pr_line_id);
SELECT core.enable_audit('purch.pr_excess_authorizations');
SELECT core.make_append_only('purch.pr_excess_authorizations');

CREATE FUNCTION purch.guard_pr_excess() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE req RECORD;
BEGIN
  SELECT r.status, r.created_by, r.company_id INTO req
    FROM purch.pr_lines l JOIN purch.purchase_requisitions r ON r.id=l.pr_id
    WHERE l.id=NEW.pr_line_id FOR UPDATE OF r;
  IF NOT FOUND OR req.company_id<>NEW.company_id OR req.status NOT IN ('SUBMITTED','CONVERTED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: excess requires an approved purchase requisition' USING ERRCODE='P0001';
  END IF;
  IF NOT core.user_holds_key(core.current_user_id(),'purch.po.authorize_excess') THEN
    RAISE EXCEPTION 'FORBIDDEN: Purchase Manager authorization required' USING ERRCODE='P0001';
  END IF;
  IF req.created_by=core.current_user_id() OR NEW.created_by<>core.current_user_id() THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: requisition creator cannot authorize excess' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.e_signatures e WHERE e.id=NEW.esign_id
    AND e.user_id=NEW.created_by AND e.record_table='purch.pr_lines' AND e.record_id=NEW.pr_line_id::text
    AND e.meaning='APPROVED' AND e.reason=NEW.reason AND e.tx_id=txid_current()) THEN
    RAISE EXCEPTION 'FORBIDDEN: an APPROVED signature for this requisition line is required' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_pr_excess BEFORE INSERT ON purch.pr_excess_authorizations
  FOR EACH ROW EXECUTE FUNCTION purch.guard_pr_excess();

CREATE FUNCTION purch.committed_pr_qty(line BIGINT, excluding_po BIGINT DEFAULT NULL) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(pl.qty),0)
  FROM purch.po_lines pl JOIN purch.purchase_orders p ON p.id=pl.po_id
  WHERE pl.pr_line_id=line AND p.status<>'CANCELLED' AND p.id IS DISTINCT FROM excluding_po;
$$;

CREATE FUNCTION purch.guard_po_requisition_qty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE req RECORD;
DECLARE excess NUMERIC;
DECLARE po RECORD;
BEGIN
  SELECT p.company_id,p.status,p.no_pr_reason INTO po FROM purch.purchase_orders p WHERE p.id=NEW.po_id;
  IF po.status<>'DRAFT' THEN RETURN NEW; END IF;
  IF NEW.pr_line_id IS NULL THEN
    IF po.no_pr_reason IS NULL OR NOT EXISTS (
      SELECT 1 FROM core.settings s WHERE s.company_id=po.company_id AND s.key='purch.po.allow_without_pr' AND s.value='true'::jsonb
    ) OR NOT EXISTS (
      SELECT 1 FROM master.items i WHERE i.id=NEW.item_id AND i.company_id=po.company_id AND i.type IN ('SPARE','CONSUMABLE')
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: PO requires a requisition unless the standalone non-GMP exception applies' USING ERRCODE='P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT l.qty, l.item_id, r.company_id, r.status INTO req
    FROM purch.pr_lines l JOIN purch.purchase_requisitions r ON r.id=l.pr_id
    WHERE l.id=NEW.pr_line_id FOR UPDATE OF r;
  IF NOT FOUND OR req.company_id<>po.company_id OR req.item_id<>NEW.item_id OR req.status NOT IN ('SUBMITTED','CONVERTED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: only a matching approved requisition line may be ordered' USING ERRCODE='P0001';
  END IF;
  SELECT coalesce(sum(a.qty),0) INTO excess
    FROM purch.pr_excess_authorizations a WHERE a.pr_line_id=NEW.pr_line_id;
  IF purch.committed_pr_qty(NEW.pr_line_id, NEW.po_id)+NEW.qty > req.qty+excess THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: ordered quantity exceeds requisition and authorized excess' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_po_requisition_qty BEFORE INSERT OR UPDATE OF pr_line_id,item_id,qty ON purch.po_lines
  FOR EACH ROW EXECUTE FUNCTION purch.guard_po_requisition_qty();

CREATE OR REPLACE FUNCTION purch.check_converted_pr_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE req RECORD;
BEGIN
  IF OLD.pr_line_id IS NULL THEN RETURN NULL; END IF;
  SELECT r.status,r.doc_no,l.qty INTO req FROM purch.pr_lines l
    JOIN purch.purchase_requisitions r ON r.id=l.pr_id WHERE l.id=OLD.pr_line_id;
  IF req.status='CONVERTED' AND purch.committed_pr_qty(OLD.pr_line_id)<req.qty THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the full quantity of a line of converted requisition % must stay on a purchase order', req.doc_no USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_converted_pr_qty AFTER UPDATE OF qty ON purch.po_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION purch.check_converted_pr_lines();

-- A requisition is converted when its full quantities are committed.
CREATE OR REPLACE FUNCTION purch.guard_purchase_requisitions() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  approval_status TEXT;
  pr_approval_id BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a requisition starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status <> 'DRAFT'
     AND (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by'])
         IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: requisition % is % and can no longer be edited', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status IN ('DRAFT', 'PENDING_APPROVAL') AND (TG_OP = 'INSERT' OR NEW.department IS DISTINCT FROM OLD.department OR NEW.status = 'PENDING_APPROVAL')
     AND (NEW.department IS NULL OR NEW.department NOT IN ('Procurement','Production','Warehouse','Finance','Sales','QC','QA')) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: select a requesting department' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' OR OLD.status = 'PENDING_APPROVAL' THEN
    SELECT a.id, a.status INTO pr_approval_id, approval_status
    FROM core.approvals a
    WHERE a.company_id = NEW.company_id AND a.doc_type = 'PURCHASE_REQUISITION'
      AND a.doc_table = 'purch.purchase_requisitions' AND a.doc_id = NEW.id::text
    ORDER BY a.id DESC LIMIT 1;
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' THEN
    IF OLD.status <> 'DRAFT' OR approval_status IS DISTINCT FROM 'PENDING'
       OR NOT EXISTS (SELECT 1 FROM purch.pr_lines WHERE pr_id = NEW.id)
       OR NOT EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id = pr_approval_id)
       OR EXISTS (
         SELECT 1 FROM core.approval_steps s LEFT JOIN core.approval_rules r ON r.id = s.rule_id
         WHERE s.approval_id = pr_approval_id AND
           r.doc_type IS DISTINCT FROM 'PURCHASE_REQUISITION_' || upper(NEW.department)
       ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a requisition needs a pending approval for its department' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'PENDING_APPROVAL' AND (
      (NEW.status = 'SUBMITTED' AND (approval_status IS DISTINCT FROM 'APPROVED' OR EXISTS (
        SELECT 1 FROM core.approval_steps s WHERE s.approval_id = pr_approval_id
        AND s.acted_by = NEW.created_by
      ))) OR
      (NEW.status = 'DRAFT' AND approval_status IS DISTINCT FROM 'REJECTED') OR
      (NEW.status = 'CANCELLED' AND approval_status IS DISTINCT FROM 'CANCELLED') OR
      NEW.status NOT IN ('SUBMITTED','DRAFT','CANCELLED')
    ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a requisition must follow its department approval decision' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'SUBMITTED' AND OLD.status NOT IN ('PENDING_APPROVAL', 'CONVERTED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a requisition cannot bypass department approval' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'SUBMITTED' AND OLD.status = 'CONVERTED'
     AND NOT EXISTS (SELECT 1 FROM purch.pr_lines l
                      WHERE l.pr_id = NEW.id AND purch.committed_pr_qty(l.id) < l.qty) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: requisition % has every line on a purchase order; it stays CONVERTED', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CONVERTED'
     AND (OLD.status <> 'SUBMITTED' OR EXISTS (SELECT 1 FROM purch.pr_lines l
                  WHERE l.pr_id = NEW.id AND purch.committed_pr_qty(l.id) < l.qty)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: requisition % must be orderable and have every line on a purchase order', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
