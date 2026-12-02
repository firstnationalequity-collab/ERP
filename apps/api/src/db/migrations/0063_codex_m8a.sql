-- M8 Part A: receivables documents and their source evidence.
CREATE TABLE fin.ar_documents (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('SALES_INVOICE','TOLL_INVOICE','CREDIT_NOTE','CUSTOMER_RECEIPT')),
  status TEXT NOT NULL CHECK (status IN ('DRAFT','PENDING_APPROVAL','POSTED','REVERSED','CANCELLED')),
  customer_id BIGINT NOT NULL REFERENCES master.customers(id),
  doc_date DATE NOT NULL,
  due_date DATE,
  invoice_id BIGINT REFERENCES fin.ar_documents(id),
  reason TEXT,
  bank_account_id BIGINT REFERENCES fin.accounts(id),
  bank_reference TEXT,
  received_amount NUMERIC(18,2),
  wht_amount NUMERIC(18,2),
  total NUMERIC(18,2) NOT NULL CHECK (total > 0),
  journal_id BIGINT UNIQUE REFERENCES fin.journal_entries(id),
  reverse_journal_id BIGINT UNIQUE REFERENCES fin.journal_entries(id),
  approved_request_id BIGINT REFERENCES core.approvals(id),
  file_name TEXT,
  checksum TEXT CHECK (checksum ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (company_id,doc_no),
  CHECK ((kind IN ('SALES_INVOICE','TOLL_INVOICE')) = (due_date IS NOT NULL)),
  CHECK (due_date IS NULL OR due_date >= doc_date),
  CHECK ((kind = 'CREDIT_NOTE') = (invoice_id IS NOT NULL)),
  CHECK (kind <> 'CREDIT_NOTE' OR length(btrim(coalesce(reason,''))) >= 3),
  CHECK (kind <> 'CUSTOMER_RECEIPT' OR (
    bank_account_id IS NOT NULL AND length(btrim(coalesce(bank_reference,''))) > 0
    AND received_amount IS NOT NULL AND received_amount > 0 AND wht_amount IS NOT NULL AND wht_amount >= 0
    AND total = received_amount + wht_amount)),
  CHECK ((status IN ('POSTED','REVERSED')) = (journal_id IS NOT NULL)),
  CHECK ((status = 'REVERSED') = (reverse_journal_id IS NOT NULL)),
  CHECK ((status IN ('POSTED','REVERSED') AND kind IN ('SALES_INVOICE','TOLL_INVOICE')) = (checksum IS NOT NULL AND file_name IS NOT NULL))
);
CREATE INDEX ar_documents_customer_idx ON fin.ar_documents(company_id,customer_id,kind,status,due_date);
CREATE INDEX ar_documents_invoice_idx ON fin.ar_documents(invoice_id);
SELECT core.enable_audit('fin.ar_documents');
SELECT core.enable_touch('fin.ar_documents');
SELECT core.forbid_delete('fin.ar_documents');
SELECT core.require_transition('fin.ar_documents');

CREATE TABLE fin.ar_invoice_lines (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  document_id BIGINT NOT NULL REFERENCES fin.ar_documents(id),
  delivery_line_id BIGINT NOT NULL REFERENCES sales.delivery_lines(id),
  item_id BIGINT NOT NULL REFERENCES master.items(id),
  tax_code_id BIGINT REFERENCES master.tax_codes(id),
  tax_rate NUMERIC(9,4) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 100),
  qty NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  base_qty NUMERIC(18,4) NOT NULL CHECK (base_qty > 0),
  source_price NUMERIC(18,6) NOT NULL CHECK (source_price > 0),
  exchange_rate NUMERIC(18,6) NOT NULL CHECK (exchange_rate > 0),
  source_currency TEXT NOT NULL,
  net NUMERIC(18,2) NOT NULL CHECK (net > 0),
  tax NUMERIC(18,2) NOT NULL CHECK (tax = round(net * tax_rate / 100,2)),
  batches JSONB NOT NULL CHECK (jsonb_typeof(batches) = 'array'),
  toll_materials JSONB NOT NULL CHECK (jsonb_typeof(toll_materials) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (document_id,delivery_line_id)
);
CREATE INDEX ar_invoice_lines_delivery_idx ON fin.ar_invoice_lines(delivery_line_id);
SELECT core.enable_audit('fin.ar_invoice_lines');
SELECT core.make_append_only('fin.ar_invoice_lines');

CREATE TABLE fin.ar_credit_lines (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  document_id BIGINT NOT NULL REFERENCES fin.ar_documents(id),
  invoice_line_id BIGINT NOT NULL REFERENCES fin.ar_invoice_lines(id),
  return_receipt_id BIGINT REFERENCES sales.return_receipts(id),
  qty NUMERIC(18,4) CHECK (qty > 0),
  net NUMERIC(18,2) NOT NULL CHECK (net > 0),
  tax NUMERIC(18,2) NOT NULL CHECK (tax >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  CHECK ((return_receipt_id IS NULL) = (qty IS NULL))
);
CREATE INDEX ar_credit_lines_invoice_line_idx ON fin.ar_credit_lines(invoice_line_id);
CREATE INDEX ar_credit_lines_return_idx ON fin.ar_credit_lines(return_receipt_id);
SELECT core.enable_audit('fin.ar_credit_lines');
SELECT core.make_append_only('fin.ar_credit_lines');

CREATE TABLE fin.ar_allocations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  receipt_id BIGINT NOT NULL REFERENCES fin.ar_documents(id),
  invoice_id BIGINT NOT NULL REFERENCES fin.ar_documents(id),
  amount NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (receipt_id,invoice_id)
);
CREATE INDEX ar_allocations_invoice_idx ON fin.ar_allocations(invoice_id);
SELECT core.enable_audit('fin.ar_allocations');
SELECT core.make_append_only('fin.ar_allocations');

CREATE FUNCTION fin.invoice_open(p_invoice BIGINT, p_as_of DATE) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT i.total
    - coalesce((SELECT sum(a.amount) FROM fin.ar_allocations a JOIN fin.ar_documents r ON r.id=a.receipt_id
      JOIN fin.journal_entries j ON j.id=r.journal_id LEFT JOIN fin.journal_entries rev ON rev.id=r.reverse_journal_id
      WHERE a.invoice_id=i.id AND j.entry_date <= p_as_of AND (rev.id IS NULL OR rev.entry_date > p_as_of)),0)
    - coalesce((SELECT sum(c.total) FROM fin.ar_documents c JOIN fin.journal_entries j ON j.id=c.journal_id
      LEFT JOIN fin.journal_entries rev ON rev.id=c.reverse_journal_id WHERE c.invoice_id=i.id AND c.kind='CREDIT_NOTE'
      AND j.entry_date <= p_as_of AND (rev.id IS NULL OR rev.entry_date > p_as_of)),0)
  FROM fin.ar_documents i WHERE i.id=p_invoice
$$;

CREATE FUNCTION fin.guard_ar_invoice_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  doc fin.ar_documents%ROWTYPE;
  origin RECORD;
BEGIN
  SELECT * INTO doc FROM fin.ar_documents WHERE id=NEW.document_id FOR UPDATE;
  SELECT d.status, dl.qty, dl.base_qty, dl.owner_customer_id, so.customer_id, so.currency, so.exchange_rate, sl.item_id, sl.unit_price
    INTO origin FROM sales.delivery_lines dl JOIN sales.delivery_orders d ON d.id=dl.delivery_id
    JOIN sales.sales_order_lines sl ON sl.id=dl.order_line_id JOIN sales.sales_orders so ON so.id=d.order_id
    WHERE dl.id=NEW.delivery_line_id AND d.company_id=NEW.company_id FOR UPDATE OF dl;
  IF doc.company_id IS DISTINCT FROM NEW.company_id OR doc.status <> 'DRAFT'
     OR doc.kind NOT IN ('SALES_INVOICE','TOLL_INVOICE') OR origin.status IS DISTINCT FROM 'DISPATCHED'
     OR origin.customer_id IS DISTINCT FROM doc.customer_id
     OR (doc.kind='TOLL_INVOICE') <> (origin.owner_customer_id IS NOT NULL)
     OR (NEW.qty,NEW.base_qty,NEW.item_id,NEW.source_price,NEW.source_currency,NEW.exchange_rate)
        IS DISTINCT FROM (origin.qty,origin.base_qty,origin.item_id,origin.unit_price,origin.currency,origin.exchange_rate) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice lines must match a dispatched delivery of this customer' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM master.items i JOIN master.tax_codes t ON t.id=i.tax_code_id
    WHERE i.id=NEW.item_id AND i.company_id=NEW.company_id AND t.id=NEW.tax_code_id
      AND t.company_id=NEW.company_id AND t.kind='SALES_TAX' AND t.is_active AND t.rate=NEW.tax_rate)
    OR (doc.kind='SALES_INVOICE' AND NEW.net<>round(NEW.qty*NEW.source_price*NEW.exchange_rate,2)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invoice amounts must match the sales order and product tax code' USING ERRCODE='P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM fin.ar_invoice_lines l JOIN fin.ar_documents d ON d.id=l.document_id
      WHERE l.delivery_line_id=NEW.delivery_line_id AND d.status IN ('DRAFT','POSTED')) THEN
    RAISE EXCEPTION 'ALREADY_EXISTS: the delivery line is already on an invoice' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_ar_invoice_line BEFORE INSERT ON fin.ar_invoice_lines FOR EACH ROW EXECUTE FUNCTION fin.guard_ar_invoice_line();

CREATE FUNCTION fin.guard_ar_credit_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d fin.ar_documents%ROWTYPE;
  l fin.ar_invoice_lines%ROWTYPE;
  invoice fin.ar_documents%ROWTYPE;
  returned_qty NUMERIC;
  previous RECORD;
BEGIN
  SELECT * INTO d FROM fin.ar_documents WHERE id=NEW.document_id FOR UPDATE;
  SELECT * INTO invoice FROM fin.ar_documents WHERE id=d.invoice_id FOR UPDATE;
  SELECT * INTO l FROM fin.ar_invoice_lines WHERE id=NEW.invoice_line_id;
  IF d.kind <> 'CREDIT_NOTE' OR d.status <> 'DRAFT' OR invoice.status <> 'POSTED'
     OR d.company_id IS DISTINCT FROM NEW.company_id OR d.invoice_id IS DISTINCT FROM l.document_id THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: credit a line of the posted source invoice' USING ERRCODE='P0001';
  END IF;
  SELECT coalesce(sum(c.net),0) AS net, coalesce(sum(c.tax),0) AS tax INTO previous
    FROM fin.ar_credit_lines c JOIN fin.ar_documents n ON n.id=c.document_id
    WHERE c.invoice_line_id=l.id AND n.status NOT IN ('CANCELLED','REVERSED');
  IF NEW.net+previous.net > l.net OR NEW.tax+previous.tax > l.tax THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: credit exceeds the original invoice line' USING ERRCODE='P0001';
  END IF;
  IF NEW.return_receipt_id IS NOT NULL THEN
    SELECT r.qty INTO returned_qty FROM sales.return_receipts r JOIN sales.delivery_picks p ON p.id=r.pick_id
      WHERE r.id=NEW.return_receipt_id AND r.company_id=d.company_id AND p.line_id=l.delivery_line_id FOR UPDATE OF r;
    IF returned_qty IS NULL OR NEW.qty+(SELECT coalesce(sum(c.qty),0) FROM fin.ar_credit_lines c
      JOIN fin.ar_documents n ON n.id=c.document_id WHERE c.return_receipt_id=NEW.return_receipt_id
      AND n.status NOT IN ('CANCELLED','REVERSED')) > returned_qty THEN
      RAISE EXCEPTION 'RETURN_EXCEEDS_DISPATCH: credit quantity exceeds the linked return receipt' USING ERRCODE='P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_ar_credit_line BEFORE INSERT ON fin.ar_credit_lines FOR EACH ROW EXECUTE FUNCTION fin.guard_ar_credit_line();

CREATE FUNCTION fin.guard_ar_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r fin.ar_documents%ROWTYPE;
  i fin.ar_documents%ROWTYPE;
BEGIN
  SELECT * INTO r FROM fin.ar_documents WHERE id=NEW.receipt_id FOR UPDATE;
  SELECT * INTO i FROM fin.ar_documents WHERE id=NEW.invoice_id FOR UPDATE;
  IF r.kind <> 'CUSTOMER_RECEIPT' OR r.status <> 'DRAFT' OR i.kind NOT IN ('SALES_INVOICE','TOLL_INVOICE')
     OR i.status <> 'POSTED' OR r.company_id IS DISTINCT FROM NEW.company_id OR i.customer_id <> r.customer_id
     OR i.company_id <> r.company_id OR i.doc_date > r.doc_date THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: allocate to an open invoice of this customer' USING ERRCODE='P0001';
  END IF;
  IF NEW.amount > least(fin.invoice_open(i.id,core.today()),fin.invoice_open(i.id,r.doc_date)) OR NEW.amount + (SELECT coalesce(sum(amount),0)
      FROM fin.ar_allocations WHERE receipt_id=r.id) > r.total THEN
    RAISE EXCEPTION 'AR_ALLOCATION_EXCEEDS_OPEN: the allocation exceeds the open invoice or receipt amount' USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_ar_allocation BEFORE INSERT ON fin.ar_allocations FOR EACH ROW EXECUTE FUNCTION fin.guard_ar_allocation();

CREATE FUNCTION fin.guard_ar_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j fin.journal_entries%ROWTYPE;
  expected NUMERIC;
  source TEXT;
  key TEXT;
BEGIN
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
CREATE TRIGGER guard_ar_document BEFORE INSERT OR UPDATE ON fin.ar_documents FOR EACH ROW EXECUTE FUNCTION fin.guard_ar_document();

CREATE FUNCTION fin.check_ar_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='POSTED' AND NEW.kind IN ('SALES_INVOICE','TOLL_INVOICE') AND NOT EXISTS (
    SELECT 1 FROM core.attachments a WHERE a.record_table='fin.ar_documents' AND a.record_id=NEW.id::text
      AND a.company_id=NEW.company_id AND a.sha256=NEW.checksum AND a.file_name=NEW.file_name AND a.content_type='application/pdf'
  ) THEN
    RAISE EXCEPTION 'FILE_INTEGRITY_FAILED: invoice posting needs the matching PDF' USING ERRCODE='P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_ar_file AFTER UPDATE ON fin.ar_documents DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION fin.check_ar_file();

CREATE OR REPLACE FUNCTION sales.unbilled_orders(p_customer BIGINT, p_except BIGINT) RETURNS NUMERIC LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(round(greatest(o.total_amount-o.invoiced_amount-coalesce((
    SELECT sum(round(al.qty*al.source_price,2)) FROM fin.ar_invoice_lines al
    JOIN fin.ar_documents ar ON ar.id=al.document_id AND ar.status='POSTED'
    JOIN sales.delivery_lines dl ON dl.id=al.delivery_line_id
    JOIN sales.delivery_orders d ON d.id=dl.delivery_id WHERE d.order_id=o.id
  ),0),0)*o.exchange_rate,2)),0)::numeric(18,2)
  FROM sales.sales_orders o WHERE o.customer_id=p_customer AND o.id<>p_except
    AND o.status IN ('CONFIRMED','PARTIALLY_DELIVERED','DELIVERED');
$$;

CREATE OR REPLACE FUNCTION fin.is_valid_posting_role(p_event TEXT, p_role TEXT) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_role = ANY (CASE p_event
    WHEN 'GRN_RECEIPT'          THEN ARRAY['INVENTORY', 'GRNI']
    WHEN 'LANDED_COST'          THEN ARRAY['INVENTORY', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING']
    WHEN 'IMPORT_TAX'           THEN ARRAY['INPUT_TAX', 'ADVANCE_TAX', 'LANDED_COST_CLEARING']
    WHEN 'VENDOR_INVOICE'       THEN ARRAY['GRNI', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'PRICE_VARIANCE', 'EXCHANGE_DIFFERENCE', 'ACCOUNTS_PAYABLE']
    WHEN 'VENDOR_PAYMENT'       THEN ARRAY['ACCOUNTS_PAYABLE', 'BANK', 'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE']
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
    WHEN 'CREDIT_NOTE'          THEN ARRAY['ACCOUNTS_RECEIVABLE','SALES_REVENUE','CONVERSION_REVENUE','OUTPUT_TAX']
    WHEN 'CUSTOMER_RECEIPT'     THEN ARRAY['BANK', 'WHT_RECEIVABLE', 'ACCOUNTS_RECEIVABLE']
    WHEN 'STOCK_ADJUSTMENT'     THEN ARRAY['INVENTORY', 'INVENTORY_LOSS', 'INVENTORY_GAIN']
    WHEN 'LOT_DESTROYED'        THEN ARRAY['REJECTION_WRITE_OFF', 'INVENTORY']
    WHEN 'LOT_RETURNED'         THEN ARRAY['ACCOUNTS_PAYABLE', 'INVENTORY', 'PRICE_VARIANCE', 'INPUT_TAX']
    WHEN 'ROUNDING_DIFFERENCE'  THEN ARRAY['INVENTORY', 'ROUNDING_DIFFERENCE']
    WHEN 'QC_SAMPLE'            THEN ARRAY['QC_SAMPLE_EXPENSE', 'INVENTORY']
    WHEN 'PRODUCTION_VARIANCE'  THEN ARRAY['PRODUCTION_VARIANCE', 'WIP']
    WHEN 'TOLL_BATCH_COST'      THEN ARRAY['TOLL_MANUFACTURING_COST', 'WIP']
    ELSE ARRAY[]::TEXT[]
  END)
$$;

ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_event_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE', 'MATERIAL_ISSUE',
  'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH', 'SALES_RETURN_RECEIPT',
  'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST'));
ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_event_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE', 'MATERIAL_ISSUE',
  'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH', 'SALES_RETURN_RECEIPT',
  'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST'));
