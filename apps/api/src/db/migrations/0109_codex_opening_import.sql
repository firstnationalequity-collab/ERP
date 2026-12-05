-- Posting events for opening balances migrated through Excel.
ALTER TABLE core.data_import_checks ADD COLUMN opening_date DATE;
ALTER TABLE core.data_import_runs ADD COLUMN opening_date DATE, ADD COLUMN opening_txid BIGINT;
ALTER TABLE core.data_import_runs ADD CONSTRAINT data_import_runs_opening_date_check
  CHECK ((kind IN ('OPENING_CUSTOMER_INVOICES','OPENING_VENDOR_INVOICES','OPENING_STOCK')) = (opening_date IS NOT NULL));

CREATE FUNCTION core.guard_opening_import() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  configured DATE;
  required_key TEXT;
BEGIN
  IF NEW.opening_date IS NULL THEN RETURN NEW; END IF;
  required_key := CASE WHEN NEW.kind = 'OPENING_STOCK' THEN 'inv.opening.import' ELSE 'fin.opening.import' END;
  IF NEW.company_id IS DISTINCT FROM core.current_company_id() OR NEW.created_by IS DISTINCT FROM core.current_user_id()
     OR NOT core.user_holds_key(core.current_user_id(), required_key) THEN
    RAISE EXCEPTION 'FORBIDDEN: opening imports require the department opening import permission' USING ERRCODE='P0001';
  END IF;
  SELECT nullif(s.value #>> '{}', '')::date INTO configured FROM core.settings s
    WHERE s.company_id=NEW.company_id AND s.key='fin.opening_date' FOR SHARE;
  IF configured IS DISTINCT FROM NEW.opening_date OR configured > core.today() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: configure the opening import date before importing' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.fiscal_periods p WHERE p.company_id=NEW.company_id
    AND p.status='OPEN' AND configured BETWEEN p.start_date AND p.end_date FOR SHARE) THEN
    RAISE EXCEPTION 'PERIOD_CLOSED: the go-live period must be open' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.data_import_checks c WHERE c.id=NEW.check_id AND c.company_id=NEW.company_id
    AND c.created_by=NEW.created_by AND c.kind=NEW.kind AND c.sha256=NEW.sha256
    AND c.row_count=NEW.row_count AND c.opening_date=NEW.opening_date AND c.created_at > now() - interval '1 hour') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an opening import needs a valid matching dry run' USING ERRCODE='P0001';
  END IF;
  NEW.opening_txid := txid_current();
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_opening_import BEFORE INSERT ON core.data_import_runs
  FOR EACH ROW EXECUTE FUNCTION core.guard_opening_import();

CREATE FUNCTION core.lock_used_opening_date() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.key='fin.opening_date' AND (NEW.value IS DISTINCT FROM OLD.value OR NEW.key IS DISTINCT FROM OLD.key)
     AND EXISTS (SELECT 1 FROM core.data_import_runs r WHERE r.company_id=OLD.company_id AND r.opening_date IS NOT NULL) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the go-live date is fixed after the first opening import' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_used_opening_date BEFORE UPDATE ON core.settings
  FOR EACH ROW EXECUTE FUNCTION core.lock_used_opening_date();

ALTER TABLE fin.ar_documents
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'NATIVE' CHECK (origin IN ('NATIVE','OPENING')),
  ADD COLUMN opening_import_id BIGINT REFERENCES core.data_import_runs(id),
  ADD COLUMN legacy_invoice_no TEXT,
  ADD COLUMN legacy_original_pkr NUMERIC(18,2),
  ADD CONSTRAINT ar_opening_invoice_shape CHECK (
    (origin='NATIVE' AND opening_import_id IS NULL AND legacy_invoice_no IS NULL AND legacy_original_pkr IS NULL)
    OR (origin='OPENING' AND kind='SALES_INVOICE' AND opening_import_id IS NOT NULL
      AND legacy_invoice_no IS NOT NULL AND length(btrim(legacy_invoice_no)) BETWEEN 1 AND 60
      AND legacy_original_pkr IS NOT NULL AND legacy_original_pkr >= total));
CREATE UNIQUE INDEX ar_opening_invoice_legacy_idx ON fin.ar_documents(company_id,customer_id,upper(btrim(legacy_invoice_no)))
  WHERE origin='OPENING' AND status<>'REVERSED';
ALTER TABLE fin.ar_documents DROP CONSTRAINT ar_documents_check7;
ALTER TABLE fin.ar_documents ADD CONSTRAINT ar_document_pdf_shape CHECK (
  (origin='NATIVE' AND status IN ('POSTED','REVERSED') AND kind IN ('SALES_INVOICE','TOLL_INVOICE'))
    = (checksum IS NOT NULL AND file_name IS NOT NULL)
  AND (origin='NATIVE' OR (checksum IS NULL AND file_name IS NULL)));

ALTER TABLE purch.vendor_invoices
  ADD COLUMN origin TEXT NOT NULL DEFAULT 'NATIVE' CHECK (origin IN ('NATIVE','OPENING')),
  ADD COLUMN opening_import_id BIGINT REFERENCES core.data_import_runs(id),
  ADD COLUMN legacy_original_pkr NUMERIC(18,2),
  ADD CONSTRAINT vendor_opening_invoice_shape CHECK (
    (origin='NATIVE' AND opening_import_id IS NULL AND legacy_original_pkr IS NULL)
    OR (origin='OPENING' AND invoice_type='CHARGES' AND opening_import_id IS NOT NULL AND currency='PKR'
      AND tax_amount=0 AND total_pkr > 0 AND legacy_original_pkr IS NOT NULL AND legacy_original_pkr >= total_pkr));
DROP INDEX purch.vendor_invoices_vendor_no_uq;
CREATE UNIQUE INDEX vendor_invoices_vendor_no_uq ON purch.vendor_invoices(company_id,vendor_id,upper(btrim(vendor_invoice_no)))
  WHERE status<>'CANCELLED' AND (origin='NATIVE' OR status<>'REVERSED');

-- An import row can only be introduced by the same request that created the audited run.
CREATE FUNCTION core.opening_document_date(run_id BIGINT, company BIGINT, expected_kind TEXT) RETURNS DATE
LANGUAGE plpgsql AS $$
DECLARE effective DATE;
BEGIN
  SELECT r.opening_date INTO effective FROM core.data_import_runs r
    WHERE r.id=run_id AND r.company_id=company AND r.kind=expected_kind
      AND r.created_by=core.current_user_id() AND r.opening_txid=txid_current();
  IF effective IS NULL OR company IS DISTINCT FROM core.current_company_id() THEN
    RAISE EXCEPTION 'FORBIDDEN: the opening document must belong to this import transaction' USING ERRCODE='P0001';
  END IF;
  RETURN effective;
END;
$$;

CREATE FUNCTION fin.assert_opening_invoice_journal(company BIGINT, journal BIGINT, invoice BIGINT,
  posting_date DATE, opening_event TEXT, party BIGINT, balance NUMERIC) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  control_role TEXT := CASE WHEN opening_event='OPENING_AR' THEN 'ACCOUNTS_RECEIVABLE' ELSE 'ACCOUNTS_PAYABLE' END;
  control_ok BOOLEAN;
  equity_ok BOOLEAN;
  line_count INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM fin.journal_entries j WHERE j.id=journal AND j.company_id=company
    AND j.event=opening_event AND j.source_type=opening_event AND j.source_id=invoice
    AND j.status='POSTED' AND j.entry_date=posting_date AND j.created_at=now() AND j.reversal_of IS NULL) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: missing posted opening invoice journal' USING ERRCODE='P0001';
  END IF;
  SELECT count(*), bool_or(EXISTS (SELECT 1 FROM fin.posting_rules p
    WHERE p.company_id=company AND p.event=opening_event AND p.account_role=control_role
      AND p.account_id=l.account_id AND p.item_category_id IS NULL AND p.is_active)
    AND CASE WHEN opening_event='OPENING_AR' THEN l.customer_id=party AND l.vendor_id IS NULL AND l.debit=balance
      ELSE l.vendor_id=party AND l.customer_id IS NULL AND l.credit=balance END),
    bool_or(EXISTS (SELECT 1 FROM fin.posting_rules p
      WHERE p.company_id=company AND p.event=opening_event AND p.account_role='OPENING_BALANCE_EQUITY'
        AND p.account_id=l.account_id AND p.item_category_id IS NULL AND p.is_active)
      AND l.customer_id IS NULL AND l.vendor_id IS NULL
      AND CASE WHEN opening_event='OPENING_AR' THEN l.credit=balance ELSE l.debit=balance END)
    INTO line_count,control_ok,equity_ok FROM fin.journal_lines l WHERE l.entry_id=journal AND l.tax_code_id IS NULL;
  IF line_count<>2 OR NOT coalesce(control_ok AND equity_ok,false)
    OR (SELECT count(*) FROM fin.journal_lines l WHERE l.entry_id=journal)<>2 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: opening balance posts only against AR or AP and opening equity' USING ERRCODE='P0001';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION fin.is_valid_posting_role(p_event TEXT, p_role TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_role = ANY (CASE p_event
    WHEN 'GRN_RECEIPT'          THEN ARRAY['INVENTORY', 'GRNI']
    WHEN 'LANDED_COST'          THEN ARRAY['INVENTORY', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING']
    WHEN 'IMPORT_TAX'           THEN ARRAY['INPUT_TAX', 'ADVANCE_TAX', 'LANDED_COST_CLEARING']
    WHEN 'VENDOR_INVOICE'       THEN ARRAY['GRNI', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'PRICE_VARIANCE', 'EXCHANGE_DIFFERENCE', 'ACCOUNTS_PAYABLE']
    WHEN 'VENDOR_PAYMENT'       THEN ARRAY['ACCOUNTS_PAYABLE', 'BANK', 'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE', 'LC_RETIREMENT_CLEARING']
    WHEN 'VENDOR_DEBIT_NOTE'    THEN ARRAY['ACCOUNTS_PAYABLE', 'PRICE_VARIANCE', 'INPUT_TAX']
    WHEN 'MATERIAL_ISSUE'       THEN ARRAY['WIP', 'INVENTORY']
    WHEN 'MATERIAL_RETURN'      THEN ARRAY['INVENTORY', 'WIP']
    WHEN 'CONVERSION_ABSORB'    THEN ARRAY['WIP', 'LABOUR_ABSORBED', 'OVERHEAD_ABSORBED']
    WHEN 'FG_OUTPUT'            THEN ARRAY['INVENTORY', 'WIP']
    WHEN 'FG_COST_ADJUSTMENT'   THEN ARRAY['INVENTORY', 'WIP']
    WHEN 'DISPATCH'             THEN ARRAY['COGS', 'INVENTORY']
    WHEN 'SALES_RETURN_RECEIPT' THEN ARRAY['INVENTORY', 'COGS']
    WHEN 'SALES_INVOICE'        THEN ARRAY['ACCOUNTS_RECEIVABLE', 'SALES_REVENUE', 'OUTPUT_TAX']
    WHEN 'TOLL_INVOICE'         THEN ARRAY['ACCOUNTS_RECEIVABLE', 'CONVERSION_REVENUE', 'OUTPUT_TAX']
    WHEN 'CREDIT_NOTE'          THEN ARRAY['ACCOUNTS_RECEIVABLE', 'SALES_REVENUE', 'CONVERSION_REVENUE', 'OUTPUT_TAX']
    WHEN 'CUSTOMER_RECEIPT'     THEN ARRAY['BANK', 'WHT_RECEIVABLE', 'ACCOUNTS_RECEIVABLE']
    WHEN 'STOCK_ADJUSTMENT'     THEN ARRAY['INVENTORY', 'INVENTORY_LOSS', 'INVENTORY_GAIN']
    WHEN 'LOT_DESTROYED'        THEN ARRAY['REJECTION_WRITE_OFF', 'INVENTORY']
    WHEN 'LOT_RETURNED'         THEN ARRAY['ACCOUNTS_PAYABLE', 'INVENTORY', 'PRICE_VARIANCE', 'INPUT_TAX']
    WHEN 'ROUNDING_DIFFERENCE'  THEN ARRAY['INVENTORY', 'ROUNDING_DIFFERENCE']
    WHEN 'QC_SAMPLE'            THEN ARRAY['QC_SAMPLE_EXPENSE', 'INVENTORY']
    WHEN 'PRODUCTION_VARIANCE'  THEN ARRAY['PRODUCTION_VARIANCE', 'WIP']
    WHEN 'TOLL_BATCH_COST'      THEN ARRAY['TOLL_MANUFACTURING_COST', 'WIP']
    WHEN 'INVENTORY_RECLASS'    THEN ARRAY['INVENTORY']
    WHEN 'LC_MARGIN_DEPOSIT'    THEN ARRAY['LC_MARGIN', 'BANK']
    WHEN 'LC_BANK_CHARGES'      THEN ARRAY['LC_BANK_CHARGES', 'BANK']
    WHEN 'LC_RETIREMENT'        THEN ARRAY['LC_RETIREMENT_CLEARING', 'LC_MARGIN', 'BANK']
    WHEN 'LC_MARGIN_REFUND'     THEN ARRAY['BANK', 'LC_MARGIN']
    WHEN 'ASSET_ACQUISITION'    THEN ARRAY['FIXED_ASSET_COST', 'ACCUMULATED_DEPRECIATION', 'FIXED_ASSET_CLEARING']
    WHEN 'DEPRECIATION'         THEN ARRAY['DEPRECIATION_EXPENSE', 'ACCUMULATED_DEPRECIATION']
    WHEN 'ASSET_DISPOSAL'       THEN ARRAY['ACCUMULATED_DEPRECIATION', 'BANK', 'ASSET_DISPOSAL_LOSS', 'ASSET_DISPOSAL_GAIN', 'FIXED_ASSET_COST']
    WHEN 'OPENING_STOCK'        THEN ARRAY['INVENTORY', 'OPENING_BALANCE_EQUITY']
    WHEN 'OPENING_AR'           THEN ARRAY['ACCOUNTS_RECEIVABLE', 'OPENING_BALANCE_EQUITY']
    WHEN 'OPENING_AP'           THEN ARRAY['ACCOUNTS_PAYABLE', 'OPENING_BALANCE_EQUITY']
    ELSE ARRAY[]::TEXT[]
  END)
$$;

ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_event_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE',
  'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH',
  'SALES_RETURN_RECEIPT', 'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT',
  'LOT_DESTROYED', 'LOT_RETURNED', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST',
  'INVENTORY_RECLASS', 'LC_MARGIN_DEPOSIT', 'LC_BANK_CHARGES', 'LC_RETIREMENT', 'LC_MARGIN_REFUND',
  'ASSET_ACQUISITION', 'DEPRECIATION', 'ASSET_DISPOSAL', 'OPENING_STOCK', 'OPENING_AR', 'OPENING_AP'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_event_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE',
  'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH',
  'SALES_RETURN_RECEIPT', 'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT',
  'LOT_DESTROYED', 'LOT_RETURNED', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST',
  'INVENTORY_RECLASS', 'LC_MARGIN_DEPOSIT', 'LC_BANK_CHARGES', 'LC_RETIREMENT', 'LC_MARGIN_REFUND',
  'ASSET_ACQUISITION', 'DEPRECIATION', 'ASSET_DISPOSAL', 'OPENING_STOCK', 'OPENING_AR', 'OPENING_AP'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_account_role_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_account_role_check CHECK (account_role IN (
  'INVENTORY', 'GRNI', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'ADVANCE_TAX', 'ACCOUNTS_PAYABLE',
  'BANK', 'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE', 'WIP', 'LABOUR_ABSORBED', 'OVERHEAD_ABSORBED', 'COGS',
  'ACCOUNTS_RECEIVABLE', 'SALES_REVENUE', 'CONVERSION_REVENUE', 'OUTPUT_TAX', 'WHT_RECEIVABLE', 'INVENTORY_LOSS',
  'INVENTORY_GAIN', 'REJECTION_WRITE_OFF', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE_EXPENSE', 'PRODUCTION_VARIANCE',
  'TOLL_MANUFACTURING_COST', 'LC_MARGIN', 'LC_BANK_CHARGES', 'LC_RETIREMENT_CLEARING', 'FIXED_ASSET_COST',
  'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE', 'FIXED_ASSET_CLEARING', 'ASSET_DISPOSAL_GAIN',
  'ASSET_DISPOSAL_LOSS', 'OPENING_BALANCE_EQUITY'));

CREATE FUNCTION fin.assert_opening_invoice_reversal(company BIGINT, invoice BIGINT, opening_event TEXT,
  reversed_journal BIGINT, effective DATE) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE document_table TEXT := CASE WHEN opening_event='OPENING_AR' THEN 'fin.ar_documents' ELSE 'purch.vendor_invoices' END;
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(),'fin.invoice.reverse') OR NOT EXISTS (
    SELECT 1 FROM core.e_signatures s WHERE s.record_table=document_table AND s.record_id=invoice::text
      AND s.user_id=core.current_user_id() AND s.meaning='REVERSED' AND s.tx_id=txid_current()) THEN
    RAISE EXCEPTION 'ESIGN_FAILED: opening invoice reversal requires a Finance Manager signature as REVERSED' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fin.journal_entries j JOIN fin.journal_entries r ON r.id=j.reversal_id
    WHERE j.company_id=company AND j.event=opening_event AND j.source_type=opening_event AND j.source_id=invoice
      AND j.status='REVERSED' AND r.status='POSTED' AND r.company_id=company AND r.reversal_of=j.id
      AND r.created_at=now() AND (reversed_journal IS NULL OR r.id=reversed_journal)
      AND (effective IS NULL OR r.entry_date=effective)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: opening invoice is reversed together with its journal' USING ERRCODE='P0001';
  END IF;
END;
$$;

CREATE FUNCTION fin.refuse_opening_invoice_artifact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM fin.ar_documents i WHERE i.id=NEW.document_id AND i.origin='OPENING') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: opening invoices have no ERP invoice PDF or FBR submission' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER refuse_opening_invoice_pdf BEFORE INSERT ON fin.ar_pdf_versions
  FOR EACH ROW EXECUTE FUNCTION fin.refuse_opening_invoice_artifact();
CREATE TRIGGER guard_aa_opening_invoice_fbr BEFORE INSERT ON fin.fbr_submissions
  FOR EACH ROW EXECUTE FUNCTION fin.refuse_opening_invoice_artifact();

CREATE FUNCTION fin.check_opening_invoice_posted() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE final_status TEXT;
BEGIN
  EXECUTE format('SELECT status FROM %I.%I WHERE id=$1',TG_TABLE_SCHEMA,TG_TABLE_NAME) INTO final_status USING NEW.id;
  IF final_status IS DISTINCT FROM 'POSTED' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: an opening invoice is posted by the same import transaction' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_opening_receivable_posted AFTER INSERT ON fin.ar_documents DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.origin='OPENING') EXECUTE FUNCTION fin.check_opening_invoice_posted();
CREATE CONSTRAINT TRIGGER check_opening_payable_posted AFTER INSERT ON purch.vendor_invoices DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.origin='OPENING') EXECUTE FUNCTION fin.check_opening_invoice_posted();

CREATE OR REPLACE FUNCTION fin.check_ar_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.origin='NATIVE' AND NEW.status='POSTED' AND NEW.kind IN ('SALES_INVOICE','TOLL_INVOICE') AND NOT EXISTS (
    SELECT 1 FROM core.attachments a WHERE a.record_table='fin.ar_documents' AND a.record_id=NEW.id::text
      AND a.company_id=NEW.company_id AND a.sha256=NEW.checksum AND a.file_name=NEW.file_name AND a.content_type='application/pdf'
  ) THEN
    RAISE EXCEPTION 'FILE_INTEGRITY_FAILED: invoice posting needs the matching PDF' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION fin.guard_ar_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j fin.journal_entries%ROWTYPE;
  expected NUMERIC;
  source TEXT;
  key TEXT;
  effective DATE;
BEGIN
  IF TG_OP='UPDATE' AND NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'RECORD_LOCKED: invoice origin is permanent' USING ERRCODE='P0001';
  END IF;
  IF NEW.origin='OPENING' THEN
    IF TG_OP='UPDATE' AND OLD.status='POSTED' THEN
      IF NEW.status<>'REVERSED' OR (to_jsonb(OLD)-ARRAY['status','reverse_journal_id','updated_at','updated_by'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','reverse_journal_id','updated_at','updated_by']) THEN
        RAISE EXCEPTION 'RECORD_LOCKED: opening invoice may only be reversed' USING ERRCODE='P0001';
      END IF;
      IF EXISTS (SELECT 1 FROM fin.ar_allocations a JOIN fin.ar_documents d ON d.id=a.receipt_id
        WHERE a.invoice_id=NEW.id AND d.status IN ('DRAFT','POSTED'))
        OR EXISTS (SELECT 1 FROM fin.ar_documents d WHERE d.invoice_id=NEW.id AND d.status IN ('DRAFT','PENDING_APPROVAL','POSTED')) THEN
        RAISE EXCEPTION 'IN_USE: reverse or cancel the receipt or credit note first' USING ERRCODE='P0001';
      END IF;
      PERFORM fin.assert_opening_invoice_reversal(NEW.company_id,NEW.id,'OPENING_AR',NEW.reverse_journal_id,NULL);
      RETURN NEW;
    END IF;
    effective := core.opening_document_date(NEW.opening_import_id, NEW.company_id, 'OPENING_CUSTOMER_INVOICES');
    IF TG_OP='INSERT' THEN
      IF NEW.status<>'DRAFT' OR NEW.doc_date>effective OR NOT EXISTS (SELECT 1 FROM master.customers c
        WHERE c.id=NEW.customer_id AND c.company_id=NEW.company_id AND c.status='ACTIVE') THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: opening invoice needs an active customer and an invoice date on or before go-live' USING ERRCODE='P0001';
      END IF;
    ELSE
      IF OLD.status<>'DRAFT' OR NEW.status<>'POSTED' OR EXISTS (SELECT 1 FROM fin.ar_invoice_lines l WHERE l.document_id=NEW.id)
        OR (to_jsonb(OLD)-ARRAY['status','journal_id','updated_at','updated_by'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','journal_id','updated_at','updated_by']) THEN
        RAISE EXCEPTION 'RECORD_LOCKED: opening invoice may only be posted by its import' USING ERRCODE='P0001';
      END IF;
      PERFORM fin.assert_opening_invoice_journal(NEW.company_id,NEW.journal_id,NEW.id,effective,'OPENING_AR',NEW.customer_id,NEW.total);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.status <> 'DRAFT' OR NEW.company_id IS DISTINCT FROM core.current_company_id()
       OR NOT EXISTS (SELECT 1 FROM master.customers c WHERE c.id=NEW.customer_id AND c.company_id=NEW.company_id)
       OR NEW.doc_date > core.today() THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an AR document starts in DRAFT for a customer of this company' USING ERRCODE='P0001';
    END IF;
    IF NEW.due_date IS NOT NULL AND NEW.due_date <> NEW.doc_date+
      (SELECT c.payment_terms_days FROM master.customers c WHERE c.id=NEW.customer_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: invoice due date must follow customer payment terms' USING ERRCODE='P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW)-ARRAY['status','journal_id','reverse_journal_id','approved_request_id','file_name','checksum','updated_at','updated_by'])
       IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','journal_id','reverse_journal_id','approved_request_id','file_name','checksum','updated_at','updated_by'])
     OR OLD.status IN ('CANCELLED','REVERSED')
     OR (OLD.status='POSTED' AND (NEW.status <> 'REVERSED' OR (NEW.journal_id,NEW.checksum,NEW.file_name,NEW.approved_request_id)
        IS DISTINCT FROM (OLD.journal_id,OLD.checksum,OLD.file_name,OLD.approved_request_id))) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: AR document data is immutable' USING ERRCODE='P0001';
  END IF;
  IF NEW.status='POSTED' THEN
    source := NEW.kind;
    SELECT * INTO j FROM fin.journal_entries WHERE id=NEW.journal_id;
    IF j.status IS DISTINCT FROM 'POSTED' OR j.source_id IS DISTINCT FROM NEW.id OR j.source_type IS DISTINCT FROM source
       OR j.event IS DISTINCT FROM NEW.kind OR j.company_id IS DISTINCT FROM NEW.company_id OR j.entry_date < NEW.doc_date OR j.created_at<>now() THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: posting requires the document journal' USING ERRCODE='P0001';
    END IF;
    IF (SELECT coalesce(sum(l.debit-l.credit),0) FROM fin.journal_lines l WHERE l.entry_id=j.id
      AND l.customer_id=NEW.customer_id AND EXISTS (SELECT 1 FROM fin.posting_rules p WHERE p.company_id=NEW.company_id
        AND p.event=NEW.kind AND p.account_role='ACCOUNTS_RECEIVABLE' AND p.account_id=l.account_id AND p.is_active))
       <> (CASE WHEN NEW.kind IN ('SALES_INVOICE','TOLL_INVOICE') THEN NEW.total ELSE -NEW.total END) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the journal must book the total to this customer AR' USING ERRCODE='P0001';
    END IF;
    IF NEW.kind IN ('SALES_INVOICE','TOLL_INVOICE') THEN
      IF OLD.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: post a DRAFT invoice' USING ERRCODE='P0001';
      END IF;
      SELECT sum(l.net+l.tax) INTO expected FROM fin.ar_invoice_lines l WHERE l.document_id=NEW.id;
      IF EXISTS (SELECT 1 FROM fin.ar_invoice_lines l JOIN master.tax_codes t ON t.id=l.tax_code_id
        JOIN master.items i ON i.id=l.item_id WHERE l.document_id=NEW.id AND (t.is_placeholder OR NOT t.is_active OR t.kind <> 'SALES_TAX' OR t.rate<>l.tax_rate OR i.tax_code_id IS DISTINCT FROM t.id)) THEN
        RAISE EXCEPTION 'TAX_RATE_NOT_CONFIRMED: invoice sales tax must be current and confirmed' USING ERRCODE='P0001';
      END IF;
    ELSIF NEW.kind='CREDIT_NOTE' THEN
      IF OLD.status <> 'PENDING_APPROVAL' OR NOT EXISTS (SELECT 1 FROM core.approvals a WHERE a.id=NEW.approved_request_id
        AND a.doc_table='fin.ar_documents' AND a.doc_type='CREDIT_NOTE' AND a.doc_id=NEW.id::text AND a.status='APPROVED')
        OR EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id=NEW.approved_request_id AND s.acted_by=NEW.created_by) THEN
        RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: credit note needs independent approval' USING ERRCODE='P0001';
      END IF;
      PERFORM 1 FROM fin.ar_documents WHERE id=NEW.invoice_id AND status='POSTED' FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: credit requires a posted invoice' USING ERRCODE='P0001';
      END IF;
      SELECT sum(c.net+c.tax) INTO expected FROM fin.ar_credit_lines c WHERE c.document_id=NEW.id;
    ELSE
      expected := NEW.received_amount+NEW.wht_amount;
      PERFORM 1 FROM fin.ar_documents i JOIN fin.ar_allocations a ON a.invoice_id=i.id
        WHERE a.receipt_id=NEW.id ORDER BY i.id FOR UPDATE OF i;
      IF (SELECT coalesce(sum(l.debit-l.credit),0) FROM fin.journal_lines l WHERE l.entry_id=j.id AND l.account_id=NEW.bank_account_id)
        <> NEW.received_amount OR (SELECT coalesce(sum(l.debit-l.credit),0) FROM fin.journal_lines l
          WHERE l.entry_id=j.id AND l.customer_id=NEW.customer_id AND EXISTS (
            SELECT 1 FROM fin.posting_rules p WHERE p.company_id=NEW.company_id AND p.event='CUSTOMER_RECEIPT'
              AND p.account_role='WHT_RECEIVABLE' AND p.account_id=l.account_id AND p.is_active)) <> NEW.wht_amount THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: book cash to the selected bank and WHT to the receivable' USING ERRCODE='P0001';
      END IF;
      IF OLD.status <> 'DRAFT' OR EXISTS (SELECT 1 FROM fin.ar_allocations a JOIN fin.ar_documents i ON i.id=a.invoice_id WHERE a.receipt_id=NEW.id
        AND (i.status<>'POSTED' OR a.amount > least(fin.invoice_open(a.invoice_id,core.today()),fin.invoice_open(a.invoice_id,NEW.doc_date)))) THEN
        RAISE EXCEPTION 'AR_ALLOCATION_EXCEEDS_OPEN: receipt exceeds the open invoice amount' USING ERRCODE='P0001';
      END IF;
    END IF;
    IF expected IS DISTINCT FROM NEW.total THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the AR document total must match its source lines' USING ERRCODE='P0001';
    END IF;
  ELSIF NEW.status='REVERSED' THEN
    key := CASE NEW.kind WHEN 'CREDIT_NOTE' THEN 'fin.credit_note.reverse' WHEN 'CUSTOMER_RECEIPT' THEN 'fin.receipt.reverse' ELSE 'fin.invoice.reverse' END;
    IF OLD.status<>'POSTED' OR NOT EXISTS (SELECT 1 FROM core.e_signatures e WHERE e.record_table='fin.ar_documents'
      AND e.record_id=NEW.id::text AND e.tx_id=txid_current() AND e.meaning='REVERSED' AND e.user_id=core.current_user_id()
      AND core.user_holds_key(e.user_id,key))
      OR NOT EXISTS (SELECT 1 FROM fin.journal_entries e WHERE e.id=NEW.reverse_journal_id AND e.reversal_of=OLD.journal_id AND e.status='POSTED') THEN
      RAISE EXCEPTION 'ESIGN_FAILED: reverse the journal with the Finance Manager signature' USING ERRCODE='P0001';
    END IF;
    IF NEW.kind IN ('SALES_INVOICE','TOLL_INVOICE') AND (
       EXISTS (SELECT 1 FROM fin.ar_allocations a JOIN fin.ar_documents r ON r.id=a.receipt_id WHERE a.invoice_id=NEW.id AND r.status IN ('DRAFT','POSTED'))
       OR EXISTS (SELECT 1 FROM fin.ar_documents c WHERE c.invoice_id=NEW.id AND c.status IN ('DRAFT','PENDING_APPROVAL','POSTED'))) THEN
      RAISE EXCEPTION 'IN_USE: reverse or cancel the receipt and credit note first' USING ERRCODE='P0001';
    END IF;
  ELSIF NOT ((OLD.status='DRAFT' AND NEW.status='CANCELLED')
    OR (NEW.kind='CREDIT_NOTE' AND ((OLD.status='DRAFT' AND NEW.status='PENDING_APPROVAL') OR (OLD.status='PENDING_APPROVAL' AND NEW.status='DRAFT')))) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: invalid AR document action' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION purch.guard_vendor_invoices() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v RECORD;
  po RECORD;
  bad RECORD;
  sums RECORD;
  effective DATE;
  opening_journal BIGINT;
BEGIN
  IF TG_OP='UPDATE' AND NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'RECORD_LOCKED: invoice origin is permanent' USING ERRCODE='P0001';
  END IF;
  IF NEW.origin='OPENING' THEN
    IF TG_OP='UPDATE' AND OLD.status='POSTED' THEN
      IF NEW.status<>'REVERSED' OR NEW.reversed_by IS DISTINCT FROM core.current_user_id()
        OR (to_jsonb(OLD)-ARRAY['status','reversed_by','reversed_at','reversal_date','reversal_reason','updated_at','updated_by'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','reversed_by','reversed_at','reversal_date','reversal_reason','updated_at','updated_by']) THEN
        RAISE EXCEPTION 'RECORD_LOCKED: opening invoice may only be reversed' USING ERRCODE='P0001';
      END IF;
      IF EXISTS (SELECT 1 FROM purch.payment_allocations a JOIN purch.vendor_payments p ON p.id=a.payment_id
          WHERE a.invoice_id=NEW.id AND p.status NOT IN ('CANCELLED','REVERSED'))
        OR EXISTS (SELECT 1 FROM purch.debit_notes d WHERE d.invoice_id=NEW.id AND d.status NOT IN ('CANCELLED','REVERSED')) THEN
        RAISE EXCEPTION 'IN_USE: reverse or cancel the payment or debit note first' USING ERRCODE='P0001';
      END IF;
      PERFORM fin.assert_opening_invoice_reversal(NEW.company_id,NEW.id,'OPENING_AP',NULL,NEW.reversal_date);
      RETURN NEW;
    END IF;
    effective := core.opening_document_date(NEW.opening_import_id, NEW.company_id, 'OPENING_VENDOR_INVOICES');
    IF TG_OP='INSERT' THEN
      IF NEW.status<>'DRAFT' OR NEW.invoice_date>effective OR NOT EXISTS (SELECT 1 FROM master.vendors party
        WHERE party.id=NEW.vendor_id AND party.company_id=NEW.company_id AND party.status='ACTIVE') THEN
        RAISE EXCEPTION 'VALIDATION_FAILED: opening invoice needs an active vendor and an invoice date on or before go-live' USING ERRCODE='P0001';
      END IF;
    ELSE
      IF OLD.status<>'DRAFT' OR NEW.status<>'POSTED' OR NEW.posting_date IS DISTINCT FROM effective
        OR EXISTS (SELECT 1 FROM purch.vendor_invoice_lines l WHERE l.invoice_id=NEW.id)
        OR NEW.posted_by IS DISTINCT FROM core.current_user_id()
        OR (to_jsonb(OLD)-ARRAY['status','posting_date','posted_by','posted_at','updated_at','updated_by'])
          IS DISTINCT FROM (to_jsonb(NEW)-ARRAY['status','posting_date','posted_by','posted_at','updated_at','updated_by']) THEN
        RAISE EXCEPTION 'RECORD_LOCKED: opening invoice may only be posted by its import' USING ERRCODE='P0001';
      END IF;
      SELECT id INTO opening_journal FROM fin.journal_entries j WHERE j.company_id=NEW.company_id
        AND j.source_type='OPENING_AP' AND j.source_id=NEW.id AND j.status='POSTED' AND j.reversal_of IS NULL;
      PERFORM fin.assert_opening_invoice_journal(NEW.company_id,opening_journal,NEW.id,effective,'OPENING_AP',NEW.vendor_id,NEW.total_pkr);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a vendor invoice starts as DRAFT' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('CANCELLED', 'REVERSED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: vendor invoice % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'POSTED' THEN
    -- Owner 2026-11-26: a posted invoice changes only by its reversal.
    IF NEW.status <> 'REVERSED'
       OR (to_jsonb(NEW) - ARRAY['status', 'reversed_by', 'reversed_at', 'reversal_date', 'reversal_reason', 'updated_at', 'updated_by'])
          IS DISTINCT FROM
          (to_jsonb(OLD) - ARRAY['status', 'reversed_by', 'reversed_at', 'reversal_date', 'reversal_reason', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: vendor invoice % is POSTED; it changes only by its reversal', OLD.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM core.e_signatures s
          WHERE s.record_table = 'purch.vendor_invoices' AND s.record_id = NEW.id::text AND s.meaning = 'REVERSED'
            AND s.tx_id = txid_current() AND s.user_id = NEW.reversed_by AND core.user_holds_key(s.user_id, 'fin.invoice.reverse')) THEN
      RAISE EXCEPTION 'ESIGN_FAILED: reversing invoice % needs the e-signature (REVERSED) of a holder of fin.invoice.reverse', NEW.doc_no
        USING ERRCODE = 'P0001';
    END IF;
    SELECT p.doc_no INTO bad FROM purch.payment_allocations a JOIN purch.vendor_payments p ON p.id = a.payment_id
     WHERE a.invoice_id = NEW.id AND p.status NOT IN ('CANCELLED', 'REVERSED') LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'IN_USE: invoice % is on payment %; reverse or cancel the payment first', NEW.doc_no, bad.doc_no USING ERRCODE = 'P0001';
    END IF;
    SELECT d.doc_no INTO bad FROM purch.debit_notes d WHERE d.invoice_id = NEW.id AND d.status NOT IN ('CANCELLED', 'REVERSED') LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'IN_USE: invoice % has debit note %; reverse the debit note first', NEW.doc_no, bad.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM fin.journal_entries j JOIN fin.journal_entries r ON r.id = j.reversal_id
                    WHERE j.source_type = 'VENDOR_INVOICE' AND j.source_id = NEW.id AND j.event = 'VENDOR_INVOICE'
                      AND j.reversal_of IS NULL AND j.status = 'REVERSED' AND r.status = 'POSTED' AND r.entry_date = NEW.reversal_date)
       OR EXISTS (SELECT 1 FROM fin.journal_entries j WHERE j.source_type = 'VENDOR_INVOICE' AND j.source_id = NEW.id AND j.status = 'POSTED'
                    AND j.reversal_of IS NULL) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: invoice % is reversed together with its journal', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.invoice_type <> OLD.invoice_type OR NEW.vendor_id <> OLD.vendor_id OR NEW.po_id IS DISTINCT FROM OLD.po_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an invoice keeps its type, vendor and PO (cancel it and enter a new one)' USING ERRCODE = 'P0001';
  END IF;
  -- In MATCH_EXCEPTION what was billed stays: only the status, the release and the rate at posting change.
  IF TG_OP = 'UPDATE' AND OLD.status = 'MATCH_EXCEPTION'
     AND (to_jsonb(NEW) - ARRAY['status', 'exception_at', 'released_by', 'released_at', 'release_reason', 'posting_date', 'posted_by', 'posted_at',
                                'exchange_rate', 'exchange_rate_date', 'total_pkr', 'updated_at', 'updated_by'])
         IS DISTINCT FROM
         (to_jsonb(OLD) - ARRAY['status', 'exception_at', 'released_by', 'released_at', 'release_reason', 'posting_date', 'posted_by', 'posted_at',
                                'exchange_rate', 'exchange_rate_date', 'total_pkr', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: invoice % is in MATCH_EXCEPTION; it is released or returned to DRAFT, not edited', OLD.doc_no
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'REVERSED' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: only a POSTED invoice is reversed' USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id INTO v FROM master.vendors WHERE id = NEW.vendor_id;
  IF v.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the vendor belongs to another company' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.po_id IS NOT NULL THEN
    SELECT doc_no, vendor_id, currency, status, company_id INTO po FROM purch.purchase_orders WHERE id = NEW.po_id;
    IF po.company_id <> NEW.company_id OR po.vendor_id <> NEW.vendor_id OR po.currency <> NEW.currency THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a GOODS invoice is from the PO''s vendor, in the PO''s currency (PO %)', po.doc_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NEW.status IN ('DRAFT', 'CANCELLED') OR (TG_OP = 'UPDATE' AND NEW.status = OLD.status) THEN
    RETURN NEW;
  END IF;

  -- DRAFT → MATCH_EXCEPTION or → POSTED; MATCH_EXCEPTION → POSTED.
  IF NOT EXISTS (SELECT 1 FROM purch.vendor_invoice_lines WHERE invoice_id = NEW.id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % has no lines', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(sum(amount), 0) AS goods, coalesce(sum(tax_amount), 0) AS tax,
         sum(amount_pkr + tax_pkr) AS pkr, bool_and(in_tolerance) AS all_ok, count(*) FILTER (WHERE in_tolerance IS NULL) AS unchecked
    INTO sums FROM purch.vendor_invoice_lines WHERE invoice_id = NEW.id;
  IF sums.goods <> NEW.goods_amount OR sums.tax <> NEW.tax_amount THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % totals do not equal its lines', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.invoice_type = 'GOODS' THEN
    IF sums.unchecked > 0 OR EXISTS (SELECT 1 FROM purch.vendor_invoice_lines l WHERE l.invoice_id = NEW.id
                                      AND l.in_tolerance IS DISTINCT FROM purch.invoice_line_in_tolerance(l.id)) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: invoice % has a match result that does not follow the tolerances', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    SELECT l.line_no INTO bad FROM purch.vendor_invoice_lines l
      JOIN purch.grn_lines gl ON gl.id = l.grn_line_id JOIN purch.grns g ON g.id = gl.grn_id
     WHERE l.invoice_id = NEW.id AND (g.status <> 'POSTED' OR g.po_id <> NEW.po_id) LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: invoice % line % names a GRN line that is not a POSTED receipt of its PO', NEW.doc_no, bad.line_no
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NEW.status = 'MATCH_EXCEPTION' THEN
    IF OLD.status <> 'DRAFT' OR coalesce(sums.all_ok, true) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: only a DRAFT invoice with a line outside the tolerances goes to MATCH_EXCEPTION' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  -- → POSTED
  PERFORM purch.assert_vendor_active(NEW.vendor_id);
  IF OLD.status = 'DRAFT' AND NOT coalesce(sums.all_ok, true) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % is outside the match tolerances; it goes to MATCH_EXCEPTION', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'MATCH_EXCEPTION' THEN
    IF NEW.released_by IS DISTINCT FROM NEW.posted_by OR NEW.released_by = NEW.created_by OR NOT EXISTS (
         SELECT 1 FROM core.e_signatures s
          WHERE s.record_table = 'purch.vendor_invoices' AND s.record_id = NEW.id::text AND s.meaning = 'APPROVED'
            AND s.tx_id = txid_current() AND s.user_id = NEW.released_by
            AND core.user_holds_key(s.user_id, 'fin.invoice.match_release')) THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: invoice % in MATCH_EXCEPTION is released by a Finance Manager''s e-signature, not by the person who entered it', NEW.doc_no
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.released_by IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: only an invoice in MATCH_EXCEPTION is released' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.posting_date <> NEW.invoice_date THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % posts on its invoice date', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.currency <> 'PKR' AND NOT EXISTS (
       SELECT 1 FROM fin.exchange_rates r
        WHERE r.company_id = NEW.company_id AND r.currency = NEW.currency AND r.rate_date = NEW.exchange_rate_date AND r.rate = NEW.exchange_rate) THEN
    RAISE EXCEPTION 'RATE_MISSING: invoice % uses a % rate of % that is not in the rate table', NEW.doc_no, NEW.currency, NEW.exchange_rate_date
      USING ERRCODE = 'P0001';
  END IF;
  IF sums.pkr IS DISTINCT FROM NEW.total_pkr THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % lines carry % PKR, the total is %', NEW.doc_no, sums.pkr, NEW.total_pkr USING ERRCODE = 'P0001';
  END IF;
  IF NEW.invoice_type = 'GOODS' THEN
    SELECT gl.line_no INTO bad FROM purch.vendor_invoice_lines l JOIN purch.grn_lines gl ON gl.id = l.grn_line_id
     WHERE l.invoice_id = NEW.id
       AND (SELECT coalesce(sum(x.cleared_pkr), 0) FROM purch.vendor_invoice_lines x JOIN purch.vendor_invoices xi ON xi.id = x.invoice_id
             WHERE x.grn_line_id = l.grn_line_id AND (xi.status = 'POSTED' OR xi.id = NEW.id)) > purch.grn_line_receipt_value(l.grn_line_id)
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: invoice % would take more GRNI off GRN line % than its receipt booked', NEW.doc_no, bad.line_no
        USING ERRCODE = 'P0001';
    END IF;
  ELSE
    SELECT c.doc_no INTO bad FROM purch.vendor_invoice_lines l JOIN purch.landed_costs c ON c.id = l.landed_cost_id
     WHERE l.invoice_id = NEW.id
       AND (c.status <> 'POSTED' OR c.correction_of IS NOT NULL OR c.currency <> NEW.currency
            OR (c.vendor_id IS NOT NULL AND c.vendor_id <> NEW.vendor_id)
            OR l.amount > purch.landed_cost_open_foreign(c.id, NEW.id))
     LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'AMOUNT_EXCEEDS_OPEN: invoice % bills landed cost % beyond what is open (or it is not a POSTED charge of this vendor and currency)', NEW.doc_no, bad.doc_no
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fin.journal_entries j
                  WHERE j.source_type = 'VENDOR_INVOICE' AND j.source_id = NEW.id AND j.event = 'VENDOR_INVOICE'
                    AND j.status = 'POSTED' AND j.reversal_of IS NULL AND j.entry_date = NEW.posting_date) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice % has no posted journal', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
