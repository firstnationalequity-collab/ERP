-- Review of Codex PR #7 (03-12-2026): a submission whose outcome PRAL never confirmed (needs_reconciliation) was stuck
-- in FAILED forever. The Finance Manager now resolves it after checking PRAL (fbr.service reconcileFbr): ACCEPTED records
-- the FBR number found in PRAL (no new HTTP call), NOT_RECEIVED sends it again once. Clearing the flag needs that
-- person's REVIEWED e-signature on the submission in the same transaction; no other path clears it.
CREATE FUNCTION fin.guard_fbr_reconciliation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.needs_reconciliation AND NOT NEW.needs_reconciliation THEN
    IF NOT core.user_holds_key(core.current_user_id(), 'fin.fbr.retry') OR NOT EXISTS (
      SELECT FROM core.e_signatures s
       WHERE s.record_table = 'fin.fbr_submissions' AND s.record_id = OLD.id::text AND s.company_id = OLD.company_id
         AND s.user_id = core.current_user_id() AND s.meaning = 'REVIEWED' AND s.tx_id = txid_current()
    ) THEN
      RAISE EXCEPTION 'ESIGN_FAILED: an unconfirmed FBR outcome is reconciled only with the Finance Manager''s signature'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_fbr_reconciliation BEFORE UPDATE ON fin.fbr_submissions
  FOR EACH ROW EXECUTE FUNCTION fin.guard_fbr_reconciliation();
