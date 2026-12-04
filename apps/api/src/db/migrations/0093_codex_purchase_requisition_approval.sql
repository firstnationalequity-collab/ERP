ALTER TABLE purch.purchase_requisitions
  DROP CONSTRAINT purchase_requisitions_status_check,
  ADD CONSTRAINT purchase_requisitions_status_check
    CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'SUBMITTED', 'CONVERTED', 'CANCELLED'));

ALTER TABLE purch.pr_lines
  ADD COLUMN approved_stock_qty NUMERIC(18,4) CHECK (approved_stock_qty >= 0 AND approved_stock_qty <> 'NaN'::numeric),
  ADD COLUMN open_po_qty NUMERIC(18,4) CHECK (open_po_qty >= 0 AND open_po_qty <> 'NaN'::numeric);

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
                      WHERE l.pr_id = NEW.id AND NOT EXISTS (SELECT 1 FROM purch.po_lines p WHERE p.pr_line_id = l.id)) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: requisition % has every line on a purchase order; it stays CONVERTED', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CONVERTED'
     AND (OLD.status <> 'SUBMITTED' OR EXISTS (SELECT 1 FROM purch.pr_lines l
                  WHERE l.pr_id = NEW.id AND NOT EXISTS (SELECT 1 FROM purch.po_lines p WHERE p.pr_line_id = l.id))) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: requisition % must be orderable and have every line on a purchase order', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
