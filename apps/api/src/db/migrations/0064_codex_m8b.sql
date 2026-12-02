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
  IF OLD.source_type = 'MANUAL' AND OLD.status = 'DRAFT'
     AND (NEW.doc_no, NEW.entry_date, NEW.narration, NEW.source_type, NEW.source_id, NEW.event, NEW.reversal_of, NEW.company_id)
       IS DISTINCT FROM
       (OLD.doc_no, OLD.entry_date, OLD.narration, OLD.source_type, OLD.source_id, OLD.event, OLD.reversal_of, OLD.company_id)
     AND EXISTS (
       SELECT FROM core.approvals a WHERE a.company_id = OLD.company_id AND a.doc_type = 'JOURNAL'
         AND a.doc_table = 'fin.journal_entries' AND a.doc_id = OLD.id::text AND a.status IN ('PENDING', 'APPROVED')
     ) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a submitted manual journal cannot change' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.source_type = 'MANUAL' AND OLD.status = 'DRAFT' AND NEW.status = 'POSTED' THEN
    IF EXISTS (
      SELECT FROM fin.journal_lines l JOIN fin.accounts a ON a.id = l.account_id
       WHERE l.entry_id = NEW.id AND a.is_control
    ) THEN
      RAISE EXCEPTION 'CONTROL_ACCOUNT: manual journals cannot post to control accounts' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.reversal_of IS NULL AND NOT EXISTS (
      SELECT FROM core.approvals a WHERE a.company_id = NEW.company_id AND a.doc_type = 'JOURNAL'
        AND a.doc_table = 'fin.journal_entries' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
    ) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: manual journal approval is required before posting' USING ERRCODE = 'P0001';
    ELSIF NEW.reversal_of IS NOT NULL AND NOT EXISTS (
      SELECT FROM fin.journal_entries j JOIN core.e_signatures s ON s.record_id = j.id::text
       WHERE j.id = NEW.reversal_of AND j.company_id = NEW.company_id AND j.source_type = 'MANUAL'
         AND j.entry_date <= NEW.entry_date AND s.record_table = 'fin.journal_entries'
         AND s.company_id = j.company_id AND s.user_id = core.current_user_id()
         AND s.meaning = 'REVERSED' AND s.tx_id = txid_current()
    ) THEN
      RAISE EXCEPTION 'ESIGN_FAILED: a manual reversal requires the current signature on its original' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_manual_journal BEFORE UPDATE ON fin.journal_entries
  FOR EACH ROW EXECUTE FUNCTION fin.guard_manual_journal();

CREATE FUNCTION fin.guard_submitted_journal_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE entries BIGINT[];
BEGIN
  entries := CASE TG_OP WHEN 'INSERT' THEN ARRAY[NEW.entry_id] WHEN 'DELETE' THEN ARRAY[OLD.entry_id]
    ELSE ARRAY[OLD.entry_id, NEW.entry_id] END;
  IF EXISTS (
    SELECT FROM fin.journal_entries j JOIN core.approvals a ON a.doc_id = j.id::text AND a.company_id = j.company_id
      WHERE j.id = ANY(entries) AND j.source_type = 'MANUAL' AND a.doc_type = 'JOURNAL'
        AND a.doc_table = 'fin.journal_entries' AND a.status IN ('PENDING', 'APPROVED')
  ) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: lines of a submitted manual journal cannot change' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_submitted_journal_line BEFORE INSERT OR UPDATE OR DELETE ON fin.journal_lines
  FOR EACH ROW EXECUTE FUNCTION fin.guard_submitted_journal_line();

-- Period blockers use document dates and GL WIP at the period end.
CREATE FUNCTION core.period_close_blockers(p_company BIGINT, p_from DATE, p_to DATE)
RETURNS TABLE (kind TEXT, doc_id BIGINT, doc_no TEXT, doc_date DATE, status TEXT, wip NUMERIC)
LANGUAGE sql STABLE AS $$
  WITH posted_wip AS (
    SELECT l.production_order_id AS order_id, sum(l.debit - l.credit) AS balance
    FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id = e.id
    WHERE e.company_id = p_company AND e.status IN ('POSTED', 'REVERSED') AND e.entry_date <= p_to
      AND l.production_order_id IS NOT NULL
      AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id = p_company
        AND r.account_role = 'WIP' AND r.account_id = l.account_id)
    GROUP BY l.production_order_id HAVING sum(l.debit - l.credit) <> 0
  )
  SELECT 'GRN', g.id, g.doc_no, g.grn_date, g.status, NULL::numeric
    FROM purch.grns g WHERE g.company_id = p_company AND g.status = 'DRAFT' AND g.grn_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'VENDOR_INVOICE', i.id, i.doc_no, i.invoice_date, i.status, NULL::numeric
    FROM purch.vendor_invoices i WHERE i.company_id = p_company AND i.status IN ('DRAFT', 'MATCH_EXCEPTION')
      AND i.invoice_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'VENDOR_PAYMENT', p.id, p.doc_no, p.payment_date, p.status, NULL::numeric
    FROM purch.vendor_payments p WHERE p.company_id = p_company AND p.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED')
      AND p.payment_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT a.kind, a.id, a.doc_no, a.doc_date, a.status, NULL::numeric
    FROM fin.ar_documents a WHERE a.company_id = p_company AND a.status IN ('DRAFT', 'PENDING_APPROVAL')
      AND a.doc_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'JOURNAL', j.id, j.doc_no, j.entry_date, j.status, NULL::numeric
    FROM fin.journal_entries j WHERE j.company_id = p_company AND j.status = 'DRAFT' AND j.entry_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'PROD_ORDER', o.id, o.batch_no, o.planned_date, o.status, w.balance
    FROM prod.production_orders o JOIN posted_wip w ON w.order_id = o.id
    WHERE o.company_id = p_company AND o.status IN ('PLANNED', 'RELEASED', 'IN_PROCESS');
$$;
