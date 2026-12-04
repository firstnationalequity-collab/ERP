-- 0089_adjustment_gmp_qa_step (owner corrections 2026-12-04 to core enhancement 4).
--
-- 1. Stock adjustment approval: the QA Manager step applies only when a line is of a GMP item type (RM, PM, API,
--    EXCIPIENT, BULK, FG; master.is_gmp_item_type). Other items need Finance only (plus the CFO above the band). The
--    service joins the rule set STOCK_ADJUSTMENT_GMP (measure NONE, QA Manager) to step 1 of the band; here the database
--    refuses POSTED for an adjustment with a GMP line unless its approval has an APPROVED step by a role of a
--    STOCK_ADJUSTMENT_GMP rule (any version of the rule: it may have changed since the approval started).
-- 2. Cycle count sheets list every lot with stock, whatever its status (REJECTED included); counting never changes a
--    lot's status (the sheet was restricted in the service only). A REJECTED lot is never adjusted (it leaves stock
--    only by a witnessed disposal, rule 1), so its variance stays on the count for the record: a count whose only
--    variances are on REJECTED (or closed) lots CLOSES at submit (agent default 2026-12-04, PENDING OWNER).

CREATE FUNCTION inv.adjustment_gmp_approved(p_adjustment BIGINT, p_approval BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM inv.stock_adjustment_lines l
                       JOIN inv.lots lot ON lot.id = l.lot_id
                       JOIN master.items i ON i.id = lot.item_id
                      WHERE l.adjustment_id = p_adjustment AND master.is_gmp_item_type(i.type))
      OR EXISTS (SELECT 1 FROM core.approval_steps s JOIN core.approvals a ON a.id = s.approval_id
                  WHERE s.approval_id = p_approval AND s.status = 'APPROVED'
                    AND s.role_id IN (SELECT r.role_id FROM core.approval_rules r
                                       WHERE r.doc_type = 'STOCK_ADJUSTMENT_GMP' AND r.company_id = a.company_id));
$$;

-- guard_stock_adjustments (0078) with one addition in the POSTED branch: inv.adjustment_gmp_approved.
CREATE OR REPLACE FUNCTION inv.guard_stock_adjustments() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  appr_id BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a stock adjustment starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('POSTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: stock adjustment % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.cycle_count_id IS DISTINCT FROM OLD.cycle_count_id OR NEW.doc_no <> OLD.doc_no THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an adjustment keeps its number and its cycle count' USING ERRCODE = 'P0001';
  END IF;
  -- After DRAFT only the status and its stamps change (a rejection returns it to DRAFT).
  IF OLD.status <> 'DRAFT'
     AND (NEW.adjustment_date, NEW.reason_code, NEW.notes, NEW.value_pkr) IS DISTINCT FROM (OLD.adjustment_date, OLD.reason_code, OLD.notes, OLD.value_pkr) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: adjustment % is %; what it adjusts no longer changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' AND OLD.status = 'DRAFT'
     AND NOT EXISTS (SELECT 1 FROM inv.stock_adjustment_lines WHERE adjustment_id = NEW.id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % has no lines', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'POSTED' THEN
    IF OLD.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: adjustment % is posted from PENDING_APPROVAL', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    SELECT a.id INTO appr_id FROM core.approvals a
     WHERE a.doc_table = 'inv.stock_adjustments' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
     ORDER BY a.id DESC LIMIT 1;
    IF appr_id IS NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % is posted once the approval matrix approved it', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    -- Owner 2026-12-04: a GMP item's adjustment needs the QA Manager step (STOCK_ADJUSTMENT_GMP).
    IF NOT inv.adjustment_gmp_approved(NEW.id, appr_id) THEN
      RAISE EXCEPTION 'GMP_APPROVAL_REQUIRED: adjustment % moves a GMP item; the STOCK_ADJUSTMENT_GMP step (QA Manager) must approve it', NEW.doc_no
        USING ERRCODE = 'P0001';
    END IF;
    -- Rule 9: the requester, the submitter and (for a count) the counter approve no step.
    IF EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id = appr_id
                AND s.acted_by IN (NEW.created_by, NEW.submitted_by,
                                   coalesce((SELECT c.counted_by FROM inv.cycle_counts c WHERE c.id = NEW.cycle_count_id), 0))) THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: whoever requests, submits or counted adjustment % approves no step of it', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF NEW.posted_by NOT IN (SELECT s.acted_by FROM core.approval_steps s WHERE s.approval_id = appr_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % is posted by its last approver', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM inv.stock_adjustment_lines l WHERE l.adjustment_id = NEW.id AND l.movement_id IS NULL) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: every line of adjustment % is posted to the stock ledger', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- guard_cycle_counts (0078): COUNTED → CLOSED refused only for a variance on a lot that can be adjusted.
CREATE OR REPLACE FUNCTION inv.guard_cycle_counts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'OPEN' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a cycle count starts OPEN' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: cycle count % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.doc_no, NEW.location_id, NEW.abc_class) IS DISTINCT FROM (OLD.doc_no, OLD.location_id, OLD.abc_class) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a count sheet keeps its number, location and class' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'OPEN' AND NEW.status = 'COUNTED'
     AND EXISTS (SELECT 1 FROM inv.cycle_count_lines WHERE count_id = NEW.id AND (counted_qty IS NULL OR system_qty IS NULL)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: every line of count % is counted before it is submitted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'ADJUSTMENT_PROPOSED' AND NOT EXISTS (
       SELECT 1 FROM inv.stock_adjustments a WHERE a.cycle_count_id = NEW.id AND a.status IN ('DRAFT', 'PENDING_APPROVAL')) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % has no open adjustment proposal', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status = 'COUNTED'
     AND EXISTS (SELECT 1 FROM inv.cycle_count_lines l JOIN inv.lots lot ON lot.id = l.lot_id
                  WHERE l.count_id = NEW.id AND l.counted_qty <> l.system_qty
                    AND lot.status NOT IN ('REJECTED', 'DESTROYED', 'RETURNED')) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % has variances; it closes when their adjustment is posted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status = 'ADJUSTMENT_PROPOSED' AND NOT EXISTS (
       SELECT 1 FROM inv.stock_adjustments a WHERE a.cycle_count_id = NEW.id AND a.status = 'POSTED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % closes when its adjustment is posted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
