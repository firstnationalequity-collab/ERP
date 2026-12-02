-- Control accounts are reserved for module posting events.
ALTER TABLE fin.accounts ADD COLUMN is_control BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE company BIGINT;
BEGIN
  PERFORM set_config('app.user_id', '1', true);
  FOR company IN SELECT id FROM core.companies LOOP
    PERFORM set_config('app.company_id', company::text, true);
    UPDATE fin.accounts a SET is_control = true
     WHERE a.company_id = company AND (
       a.code IN ('1210', '1310', '2110', '2120') OR EXISTS (
         SELECT FROM fin.posting_rules r WHERE r.account_id = a.id
          AND r.account_role IN ('ACCOUNTS_RECEIVABLE', 'ACCOUNTS_PAYABLE', 'INVENTORY', 'GRNI')
       )
     );
  END LOOP;
END;
$$;

CREATE FUNCTION fin.mark_control_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.account_role IN ('ACCOUNTS_RECEIVABLE', 'ACCOUNTS_PAYABLE', 'INVENTORY', 'GRNI') THEN
    UPDATE fin.accounts SET is_control = true WHERE id = NEW.account_id AND NOT is_control;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mark_control_account AFTER INSERT OR UPDATE OF account_id, account_role ON fin.posting_rules
  FOR EACH ROW EXECUTE FUNCTION fin.mark_control_account();

CREATE FUNCTION fin.guard_manual_journal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_type = 'MANUAL' AND OLD.status = 'DRAFT' AND NEW.status = 'POSTED' AND NEW.reversal_of IS NULL THEN
    IF EXISTS (
      SELECT FROM fin.journal_lines l JOIN fin.accounts a ON a.id = l.account_id
       WHERE l.entry_id = NEW.id AND a.is_control
    ) THEN
      RAISE EXCEPTION 'CONTROL_ACCOUNT: manual journals cannot post to control accounts' USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (
      SELECT FROM core.approvals a WHERE a.company_id = NEW.company_id AND a.doc_type = 'JOURNAL'
        AND a.doc_table = 'fin.journal_entries' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
    ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: manual journal approval is required before posting' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_manual_journal BEFORE UPDATE OF status ON fin.journal_entries
  FOR EACH ROW EXECUTE FUNCTION fin.guard_manual_journal();
