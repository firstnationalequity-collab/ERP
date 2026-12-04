-- 0076_payment_approval_chain (core enhancement 3; owner 2026-12-03).
-- Vendor payments: the AP Officer creates and submits; the CFO, then a Director, then the Managing Director approve,
-- each a different person and none of them the creator or submitter. The Accountant holds no payment approval.
--
-- 1. The Finance Manager no longer approves payments: its `fin.payment.approve` grant is removed (the seed only adds
--    keys; docs/roles.md no longer lists it). Exactly this (role, key) pair; the audit trigger records it as SYSTEM.
--    On a fresh database (roles not seeded yet) this deletes nothing. The roles CFO, DIRECTOR and MANAGING_DIRECTOR
--    and the VENDOR_PAYMENT rule set (CFO → DIRECTOR → MANAGING_DIRECTOR) come from the seed.
-- 2. The DB refuses PENDING_APPROVAL → APPROVED unless the payment's decided approval was signed by exactly that
--    chain: three APPROVED steps, roles CFO, DIRECTOR, MANAGING_DIRECTOR in rising step order, three different people,
--    none the payment's creator or submitter (the service refuses first: APPROVAL_CHAIN_FIXED, SEGREGATION_OF_DUTIES).

SELECT set_config('app.user_id', '1', true),
       set_config('app.company_id', '1', true),
       set_config('app.reason', 'owner 2026-12-03: vendor payments approved CFO → Director → Managing Director', true);

DELETE FROM core.role_permissions rp
 USING core.roles r, core.permissions p
 WHERE r.id = rp.role_id
   AND p.id = rp.permission_id
   AND r.code = 'FINANCE_MANAGER'
   AND p.key = 'fin.payment.approve';

SELECT set_config('app.reason', '', true),
       set_config('app.user_id', '', true),
       set_config('app.company_id', '', true);

CREATE FUNCTION purch.check_payment_approval_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  appr_id BIGINT;
  chain   TEXT[];
  people  INTEGER;
  steps   INTEGER;
BEGIN
  SELECT a.id INTO appr_id
    FROM core.approvals a
   WHERE a.doc_table = 'purch.vendor_payments' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
   ORDER BY a.id DESC LIMIT 1;
  IF appr_id IS NULL THEN
    RAISE EXCEPTION 'APPROVAL_CHAIN_FIXED: payment % has no completed approval', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  SELECT array_agg(r.code ORDER BY s.step_no, s.id), count(DISTINCT s.acted_by)::int, count(DISTINCT s.step_no)::int
    INTO chain, people, steps
    FROM core.approval_steps s JOIN core.roles r ON r.id = s.role_id
   WHERE s.approval_id = appr_id AND s.status = 'APPROVED';
  IF chain IS DISTINCT FROM ARRAY['CFO', 'DIRECTOR', 'MANAGING_DIRECTOR']::text[] OR people <> 3 OR steps <> 3
     OR EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id = appr_id AND s.status <> 'APPROVED') THEN
    RAISE EXCEPTION 'APPROVAL_CHAIN_FIXED: payment % must be approved by the CFO, then a Director, then the Managing Director (three different people)', NEW.doc_no
      USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM core.approval_steps s
              WHERE s.approval_id = appr_id AND s.acted_by IN (NEW.created_by, NEW.submitted_by)) THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: whoever creates or submits payment % approves no step of it', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER check_payment_approval_chain BEFORE UPDATE OF status ON purch.vendor_payments
  FOR EACH ROW WHEN (OLD.status = 'PENDING_APPROVAL' AND NEW.status = 'APPROVED')
  EXECUTE FUNCTION purch.check_payment_approval_chain();
