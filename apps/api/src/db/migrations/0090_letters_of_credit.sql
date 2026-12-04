-- 0090_letters_of_credit (owner 2026-12-04, PRC-05: LC postings).
--
-- A letter of credit (LOC-{FY}-{SEQ:5}) is recorded by the Accountant (fin.lc.manage) for an import vendor (and
-- optionally one import PO) in the PO's currency: DRAFT → OPEN (the bank has issued it) → CLOSED, or CANCELLED from
-- DRAFT. While it is OPEN the Accountant posts, from the bank's advice, in PKR and on the advice date (an open period):
--   MARGIN_DEPOSIT   Dr LC margin deposit                 Cr Bank
--   BANK_CHARGE      Dr LC bank charges                   Cr Bank
--   RETIREMENT       Dr LC retirement clearing (amount)   Cr LC margin deposit (margin applied) + Cr Bank (the rest)
--   MARGIN_REFUND    Dr Bank                              Cr LC margin deposit
-- Each posting writes its journal through engines/posting in the same transaction; a posting never changes: a Finance
-- Manager reverses it (fin.lc.reverse, e-signature + reason), which mirrors the journal on the reversal day.
-- The bank's retirement pays the vendor: the AP Officer's vendor payment of the vendor's invoices names the LC, goes
-- through the normal approval chain and credits LC retirement clearing instead of Bank (never more than the LC's
-- retired amount not yet settled). An LC closes once its margin balance is zero and its retirements are all settled.
-- A landed cost can name the LC it was paid under (same vendor's PO when the LC names a PO).
-- Accounts are placeholders (Finance to confirm): 1250 LC margin deposits, 1260 LC retirement clearing, 6500 LC bank
-- charges (seed).


-- ---------------------------------------------------------------- letters of credit
CREATE TABLE purch.letters_of_credit (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id      BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no          TEXT          NOT NULL,
  lc_no           TEXT          NOT NULL CHECK (length(trim(lc_no)) BETWEEN 1 AND 60),   -- the bank's LC number
  bank_name       TEXT          NOT NULL CHECK (length(trim(bank_name)) BETWEEN 1 AND 120),
  vendor_id       BIGINT        NOT NULL REFERENCES master.vendors (id) ON DELETE RESTRICT,
  po_id           BIGINT        REFERENCES purch.purchase_orders (id) ON DELETE RESTRICT,
  currency        TEXT          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  lc_amount       NUMERIC(18,2) NOT NULL CHECK (lc_amount > 0),                          -- in `currency`
  issue_date      DATE          NOT NULL,
  expiry_date     DATE          NOT NULL,
  notes           TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  status          TEXT          NOT NULL CHECK (status IN ('DRAFT', 'OPEN', 'CLOSED', 'CANCELLED')),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  UNIQUE (company_id, bank_name, lc_no),
  CHECK (expiry_date >= issue_date)
);
CREATE INDEX letters_of_credit_vendor_idx ON purch.letters_of_credit (vendor_id, status);
SELECT core.enable_audit('purch.letters_of_credit');
SELECT core.enable_touch('purch.letters_of_credit');
SELECT core.forbid_delete('purch.letters_of_credit');
SELECT core.require_transition('purch.letters_of_credit');

CREATE TABLE purch.lc_postings (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  lc_id               BIGINT        NOT NULL REFERENCES purch.letters_of_credit (id) ON DELETE RESTRICT,
  kind                TEXT          NOT NULL CHECK (kind IN ('MARGIN_DEPOSIT', 'BANK_CHARGE', 'RETIREMENT', 'MARGIN_REFUND')),
  posting_date        DATE          NOT NULL,                       -- the bank advice date
  amount              NUMERIC(18,2) NOT NULL CHECK (amount > 0),    -- PKR: the whole amount of the advice
  margin_applied      NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (margin_applied >= 0),   -- RETIREMENT: paid from margin
  foreign_amount      NUMERIC(18,2) CHECK (foreign_amount > 0),     -- RETIREMENT: the bill retired, in the LC currency
  reference           TEXT          NOT NULL CHECK (length(trim(reference)) BETWEEN 1 AND 60),  -- bank advice no.
  notes               TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  journal_id          BIGINT        NOT NULL REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,
  status              TEXT          NOT NULL CHECK (status IN ('POSTED', 'REVERSED')),
  reversed_by         BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  reversed_at         TIMESTAMPTZ,
  reversal_date       DATE,
  reversal_reason     TEXT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (kind = 'RETIREMENT' OR (margin_applied = 0 AND foreign_amount IS NULL)),
  CHECK (kind <> 'RETIREMENT' OR foreign_amount IS NOT NULL),
  CHECK (margin_applied <= amount),
  CHECK ((status = 'REVERSED') = (reversed_by IS NOT NULL AND reversed_at IS NOT NULL AND reversal_date IS NOT NULL AND reversal_reason IS NOT NULL))
);
CREATE INDEX lc_postings_lc_idx ON purch.lc_postings (lc_id, status);
SELECT core.enable_audit('purch.lc_postings');
SELECT core.enable_touch('purch.lc_postings');
SELECT core.forbid_delete('purch.lc_postings');
SELECT core.require_transition('purch.lc_postings');

-- Payments and landed costs name the LC (0090).
ALTER TABLE purch.vendor_payments ADD COLUMN lc_id BIGINT REFERENCES purch.letters_of_credit (id) ON DELETE RESTRICT;
CREATE INDEX vendor_payments_lc_idx ON purch.vendor_payments (lc_id) WHERE lc_id IS NOT NULL;
ALTER TABLE purch.landed_costs ADD COLUMN lc_id BIGINT REFERENCES purch.letters_of_credit (id) ON DELETE RESTRICT;
CREATE INDEX landed_costs_lc_idx ON purch.landed_costs (lc_id) WHERE lc_id IS NOT NULL;

-- ---------------------------------------------------------------- balances of an LC

-- Margin held by the bank: deposits − refunds − margin applied at retirement (POSTED postings only).
CREATE FUNCTION purch.lc_margin_balance(p_lc BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(CASE kind WHEN 'MARGIN_DEPOSIT' THEN amount WHEN 'MARGIN_REFUND' THEN -amount
                                 WHEN 'RETIREMENT' THEN -margin_applied ELSE 0 END), 0)
    FROM purch.lc_postings WHERE lc_id = p_lc AND status = 'POSTED';
$$;

-- What the bank paid at retirement and the vendor payments through the LC have not settled yet.
CREATE FUNCTION purch.lc_unsettled(p_lc BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT sum(amount) FROM purch.lc_postings WHERE lc_id = p_lc AND kind = 'RETIREMENT' AND status = 'POSTED'), 0)
       - coalesce((SELECT sum(net_paid) FROM purch.vendor_payments WHERE lc_id = p_lc AND status = 'POSTED'), 0);
$$;

-- ---------------------------------------------------------------- guards

CREATE FUNCTION purch.guard_letters_of_credit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a letter of credit starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: LC % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'DRAFT'
     AND (NEW.doc_no, NEW.lc_no, NEW.bank_name, NEW.vendor_id, NEW.po_id, NEW.currency, NEW.lc_amount, NEW.issue_date, NEW.expiry_date)
         IS DISTINCT FROM (OLD.doc_no, OLD.lc_no, OLD.bank_name, OLD.vendor_id, OLD.po_id, OLD.currency, OLD.lc_amount, OLD.issue_date, OLD.expiry_date) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: LC % is %; its terms no longer change', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.po_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM purch.purchase_orders p WHERE p.id = NEW.po_id AND p.vendor_id = NEW.vendor_id AND p.currency = NEW.currency) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the LC''s PO is of another vendor or currency' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' THEN
    IF purch.lc_margin_balance(NEW.id) <> 0 OR purch.lc_unsettled(NEW.id) <> 0 THEN
      RAISE EXCEPTION 'LC_NOT_SETTLED: LC % closes when its margin is refunded or applied and its retirements are settled', NEW.doc_no
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_letters_of_credit BEFORE INSERT OR UPDATE ON purch.letters_of_credit
  FOR EACH ROW EXECUTE FUNCTION purch.guard_letters_of_credit();

-- A posting is made POSTED on an OPEN LC with its journal (event by kind, source the LC, same date and amount); it only
-- moves to REVERSED. Its effect never leaves the margin below zero or the settled payments above the retirements.
CREATE FUNCTION purch.guard_lc_postings() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st  TEXT;
  j   RECORD;
  ev  TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO st FROM purch.letters_of_credit WHERE id = NEW.lc_id;
    IF st IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: postings are made on an OPEN LC (this one is %)', st USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status <> 'POSTED' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an LC posting is created POSTED' USING ERRCODE = 'P0001';
    END IF;
    ev := CASE NEW.kind WHEN 'MARGIN_DEPOSIT' THEN 'LC_MARGIN_DEPOSIT' WHEN 'BANK_CHARGE' THEN 'LC_BANK_CHARGES'
                        WHEN 'RETIREMENT' THEN 'LC_RETIREMENT' ELSE 'LC_MARGIN_REFUND' END;
    SELECT e.event, e.status, e.source_type, e.source_id, e.entry_date,
           (SELECT sum(l.debit) FROM fin.journal_lines l WHERE l.entry_id = e.id) AS total
      INTO j FROM fin.journal_entries e WHERE e.id = NEW.journal_id;
    IF j.status IS DISTINCT FROM 'POSTED' OR j.source_type <> 'LC' OR j.source_id IS DISTINCT FROM NEW.lc_id OR j.entry_date <> NEW.posting_date OR j.total <> NEW.amount
       OR j.event IS DISTINCT FROM ev THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: an LC posting names its own posted journal of the same date, event and amount' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'REVERSED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a reversed LC posting never changes' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.lc_id, NEW.kind, NEW.posting_date, NEW.amount, NEW.margin_applied, NEW.foreign_amount, NEW.reference, NEW.journal_id)
     IS DISTINCT FROM (OLD.lc_id, OLD.kind, OLD.posting_date, OLD.amount, OLD.margin_applied, OLD.foreign_amount, OLD.reference, OLD.journal_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a posted LC posting never changes; reverse it' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_lc_postings BEFORE INSERT OR UPDATE ON purch.lc_postings
  FOR EACH ROW EXECUTE FUNCTION purch.guard_lc_postings();

-- After the statement: the LC's margin is never below zero and its payments never exceed its retirements.
CREATE FUNCTION purch.check_lc_balances() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lc BIGINT := NEW.lc_id;
BEGIN
  IF lc IS NULL THEN
    RETURN NULL;
  END IF;
  IF purch.lc_margin_balance(lc) < 0 THEN
    RAISE EXCEPTION 'LC_MARGIN_INSUFFICIENT: LC % would hold a negative margin', lc USING ERRCODE = 'P0001';
  END IF;
  IF purch.lc_unsettled(lc) < 0 THEN
    RAISE EXCEPTION 'LC_RETIREMENT_EXCEEDED: payments through LC % would exceed what the bank retired', lc USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_lc_balances AFTER INSERT OR UPDATE ON purch.lc_postings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION purch.check_lc_balances();
CREATE CONSTRAINT TRIGGER check_lc_balances AFTER INSERT OR UPDATE OF status, lc_id ON purch.vendor_payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION purch.check_lc_balances();

-- A payment through an LC: the LC's vendor and currency, chosen while DRAFT, posted while the LC is OPEN.
CREATE FUNCTION purch.guard_payment_lc() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  l purch.letters_of_credit%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status <> 'DRAFT' AND NEW.lc_id IS DISTINCT FROM OLD.lc_id THEN
    RAISE EXCEPTION 'RECORD_LOCKED: payment % keeps its LC after DRAFT', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.lc_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO l FROM purch.letters_of_credit WHERE id = NEW.lc_id;
  IF l.vendor_id <> NEW.vendor_id OR l.currency <> NEW.currency THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: payment % names LC % of another vendor or currency', NEW.doc_no, l.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'POSTED' AND (TG_OP = 'INSERT' OR OLD.status <> 'POSTED') AND l.status <> 'OPEN' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: payment % is posted through an OPEN LC (% is %)', NEW.doc_no, l.doc_no, l.status USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_payment_lc BEFORE INSERT OR UPDATE ON purch.vendor_payments
  FOR EACH ROW EXECUTE FUNCTION purch.guard_payment_lc();

-- A landed cost names an OPEN or CLOSED LC; when the LC names a PO, the charge's GRN is of that PO.
CREATE FUNCTION purch.guard_landed_cost_lc() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  l purch.letters_of_credit%ROWTYPE;
BEGIN
  IF NEW.lc_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.lc_id IS NOT DISTINCT FROM OLD.lc_id) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: landed cost % keeps its LC after DRAFT', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO l FROM purch.letters_of_credit WHERE id = NEW.lc_id;
  IF l.status NOT IN ('OPEN', 'CLOSED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: LC % is %; a landed cost names an OPEN or CLOSED LC', l.doc_no, l.status USING ERRCODE = 'P0001';
  END IF;
  IF l.po_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM purch.grns g WHERE g.id = NEW.grn_id AND g.po_id = l.po_id) THEN
    RAISE EXCEPTION 'LC_MISMATCH: LC % is for another PO than this GRN''s', l.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_landed_cost_lc BEFORE INSERT OR UPDATE ON purch.landed_costs
  FOR EACH ROW EXECUTE FUNCTION purch.guard_landed_cost_lc();

-- ---------------------------------------------------------------- LC posting events (generated from PostingEventRoles)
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
    ELSE ARRAY[]::TEXT[]
  END)
$$;

ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_event_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE',
  'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH',
  'SALES_RETURN_RECEIPT', 'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT',
  'LOT_DESTROYED', 'LOT_RETURNED', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST',
  'INVENTORY_RECLASS', 'LC_MARGIN_DEPOSIT', 'LC_BANK_CHARGES', 'LC_RETIREMENT', 'LC_MARGIN_REFUND'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_event_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE',
  'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH',
  'SALES_RETURN_RECEIPT', 'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT',
  'LOT_DESTROYED', 'LOT_RETURNED', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST',
  'INVENTORY_RECLASS', 'LC_MARGIN_DEPOSIT', 'LC_BANK_CHARGES', 'LC_RETIREMENT', 'LC_MARGIN_REFUND'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_account_role_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_account_role_check CHECK (account_role IN (
  'INVENTORY', 'GRNI', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'ADVANCE_TAX', 'ACCOUNTS_PAYABLE',
  'BANK', 'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE', 'WIP', 'LABOUR_ABSORBED', 'OVERHEAD_ABSORBED', 'COGS',
  'ACCOUNTS_RECEIVABLE', 'SALES_REVENUE', 'CONVERSION_REVENUE', 'OUTPUT_TAX', 'WHT_RECEIVABLE', 'INVENTORY_LOSS',
  'INVENTORY_GAIN', 'REJECTION_WRITE_OFF', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE_EXPENSE', 'PRODUCTION_VARIANCE',
  'TOLL_MANUFACTURING_COST', 'LC_MARGIN', 'LC_BANK_CHARGES', 'LC_RETIREMENT_CLEARING'));
