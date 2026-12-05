-- 0105 (review of Codex PR #10, 04-12-2026): an RFQ waiver needs an independent approver in the database too.
-- The service refuses the RFQ creator as waiver approver (rfqs.service.ts assertMayApprove) and core.guard_approval_steps
-- refuses the waiver requester; 0104 only checked that an APPROVED waiver approval exists. Here the RFQ cannot become
-- WAIVED when its creator approved any step of the waiver approval.
CREATE FUNCTION purch.guard_rfq_waiver_independent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT FROM core.approvals a JOIN core.approval_steps s ON s.approval_id = a.id
     WHERE a.company_id = NEW.company_id AND a.doc_table = 'purch.rfqs' AND a.doc_id = NEW.id::text
       AND a.doc_type = 'RFQ_WAIVER' AND a.status = 'APPROVED'
       AND s.acted_by IN (NEW.created_by, a.requested_by)
  ) THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the RFQ creator or waiver requester cannot approve the waiver' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_rfq_waiver_independent BEFORE UPDATE OF status ON purch.rfqs
  FOR EACH ROW WHEN (NEW.status = 'WAIVED' AND OLD.status IS DISTINCT FROM 'WAIVED')
  EXECUTE FUNCTION purch.guard_rfq_waiver_independent();
