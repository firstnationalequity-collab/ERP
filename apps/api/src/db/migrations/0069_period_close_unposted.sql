-- Owner 2026-12-03 (period close, architecture §7.10): a period does not close while documents dated in it are
-- unposted: DRAFT or pending-approval GRNs, landed costs, vendor invoices, payments, debit notes, sales invoices,
-- credit notes, receipts and journal vouchers, and vendor invoices in MATCH_EXCEPTION (PERIOD_HAS_UNPOSTED; no
-- acknowledgement overrides it). Open batches with WIP at the period end stay a warning the closer acknowledges.

CREATE OR REPLACE FUNCTION core.period_close_blockers(p_company BIGINT, p_from DATE, p_to DATE)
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
  SELECT 'LANDED_COST', c.id, c.doc_no, c.charge_date, c.status, NULL::numeric
    FROM purch.landed_costs c WHERE c.company_id = p_company AND c.status = 'DRAFT' AND c.charge_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'VENDOR_INVOICE', i.id, i.doc_no, i.invoice_date, i.status, NULL::numeric
    FROM purch.vendor_invoices i WHERE i.company_id = p_company AND i.status IN ('DRAFT', 'MATCH_EXCEPTION')
      AND i.invoice_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'VENDOR_PAYMENT', p.id, p.doc_no, p.payment_date, p.status, NULL::numeric
    FROM purch.vendor_payments p WHERE p.company_id = p_company AND p.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED')
      AND p.payment_date BETWEEN p_from AND p_to
  UNION ALL
  SELECT 'DEBIT_NOTE', n.id, n.doc_no, n.dn_date, n.status, NULL::numeric
    FROM purch.debit_notes n WHERE n.company_id = p_company AND n.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED')
      AND n.dn_date BETWEEN p_from AND p_to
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

CREATE FUNCTION core.refuse_close_with_unposted() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  listed TEXT;
BEGIN
  IF OLD.status = 'OPEN' AND NEW.status = 'CLOSED' THEN
    SELECT string_agg(b.kind || ' ' || b.doc_no || ' (' || b.status || ')', ', ' ORDER BY b.kind, b.doc_date, b.doc_id)
      INTO listed
      FROM core.period_close_blockers(NEW.company_id, NEW.start_date, NEW.end_date) b
     WHERE b.kind <> 'PROD_ORDER';
    IF listed IS NOT NULL THEN
      RAISE EXCEPTION 'PERIOD_HAS_UNPOSTED: post or cancel the documents dated in % first: %', NEW.name, listed USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER refuse_close_with_unposted BEFORE UPDATE OF status ON core.fiscal_periods
  FOR EACH ROW EXECUTE FUNCTION core.refuse_close_with_unposted();
