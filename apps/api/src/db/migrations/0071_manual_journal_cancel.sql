-- Owner 03-12-2026 (answer 3): a manual journal voucher may be cancelled while DRAFT (also while waiting for or after
-- its approval, as long as it is not posted) by its creator or by the Finance Manager, with a reason (status history).
-- CANCELLED is final: it never posts, its lines never change, and it does not block period close (0069 lists DRAFT only).
-- System journals and reversal entries are never cancelled.

ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_status_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_status_check
  CHECK (status IN ('DRAFT', 'POSTED', 'REVERSED', 'CANCELLED'));
ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_check1;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_posted_stamp_check
  CHECK (status IN ('DRAFT', 'CANCELLED') OR (posted_at IS NOT NULL AND posted_by IS NOT NULL));
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_cancel_manual_only
  CHECK (status <> 'CANCELLED' OR (source_type = 'MANUAL' AND reversal_of IS NULL AND posted_at IS NULL));

CREATE FUNCTION fin.guard_journal_cancel() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor BIGINT := core.current_user_id();
BEGIN
  IF OLD.status = 'CANCELLED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: journal % is CANCELLED and never changes or posts', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CANCELLED' THEN
    IF OLD.status <> 'DRAFT' OR OLD.source_type <> 'MANUAL' OR OLD.reversal_of IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: only a DRAFT manual journal voucher is cancelled' USING ERRCODE = 'P0001';
    END IF;
    IF actor IS DISTINCT FROM OLD.created_by AND NOT core.user_holds_key(actor, 'fin.journal.approve') THEN
      RAISE EXCEPTION 'FORBIDDEN: a journal voucher is cancelled by its creator or the Finance Manager' USING ERRCODE = 'P0001';
    END IF;
    IF actor = OLD.created_by AND NOT core.user_holds_key(actor, 'fin.journal.manage')
       AND NOT core.user_holds_key(actor, 'fin.journal.approve') THEN
      RAISE EXCEPTION 'FORBIDDEN: cancelling a journal voucher needs fin.journal.manage' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (
      SELECT FROM core.approvals a WHERE a.company_id = OLD.company_id AND a.doc_type = 'JOURNAL'
         AND a.doc_table = 'fin.journal_entries' AND a.doc_id = OLD.id::text AND a.status = 'PENDING'
    ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: withdraw the waiting approval before cancelling the voucher' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_journal_cancel BEFORE UPDATE ON fin.journal_entries
  FOR EACH ROW EXECUTE FUNCTION fin.guard_journal_cancel();

-- An approval is never started on a cancelled voucher.
CREATE FUNCTION fin.refuse_approval_of_cancelled_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.doc_type = 'JOURNAL' AND NEW.doc_table = 'fin.journal_entries' AND NEW.status = 'PENDING' AND EXISTS (
    SELECT FROM fin.journal_entries j WHERE j.id::text = NEW.doc_id AND j.status = 'CANCELLED'
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a cancelled journal voucher is not submitted' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER refuse_approval_of_cancelled_journal BEFORE INSERT OR UPDATE OF status ON core.approvals
  FOR EACH ROW EXECUTE FUNCTION fin.refuse_approval_of_cancelled_journal();
