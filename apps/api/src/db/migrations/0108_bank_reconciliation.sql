-- 0108 (FIN-02, owner 2026-12-05): bank reconciliation.
--
-- A bank account is a postable GL account named with role BANK in an active posting rule (receipts, payments, LCs).
-- Statement lines (fin.bank_statement_lines) are imported or entered per bank account by the Accountant
-- (fin.bank.reconcile): signed amount, + money in, − money out. A match (fin.bank_matches + lines) ties statement lines
-- to posted journal lines of the same bank account whose amounts agree: Σ statement = Σ (debit − credit). One statement
-- line or journal line is in at most one active match. A match is dated by its latest line.
-- A reconciliation (fin.bank_reconciliations) per account and month holds the statement opening / closing balance; the
-- report compares the bank balance and the book balance with their reconciling items (unmatched as at month end).
-- Locking a month (Finance Manager, fin.bank.lock, e-signature) needs: the month ended, the previous reconciliation
-- locked, opening + the month's statement lines = closing, and adjusted bank balance = adjusted book balance. After
-- that nothing dated in the locked month changes on that account: no statement line, no match ending in it, no undo
-- of such a match, and no journal posting to the bank account dated in it.

-- ---------------------------------------------------------------- helpers
CREATE FUNCTION fin.is_bank_account(p_company BIGINT, p_account BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM fin.posting_rules r JOIN fin.accounts a ON a.id = r.account_id
                  WHERE r.company_id = p_company AND r.account_id = p_account AND r.account_role = 'BANK' AND r.is_active
                    AND a.is_postable);
$$;

-- ---------------------------------------------------------------- reconciliations (one per bank account and month)
CREATE TABLE fin.bank_reconciliations (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  account_id        BIGINT        NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  month             DATE          NOT NULL CHECK (extract(day FROM month) = 1),
  statement_opening NUMERIC(18,2) NOT NULL CHECK (statement_opening <> 'NaN'::numeric),
  statement_closing NUMERIC(18,2) NOT NULL CHECK (statement_closing <> 'NaN'::numeric),
  status            TEXT          NOT NULL CHECK (status IN ('OPEN', 'LOCKED')),
  -- Snapshot at lock.
  book_balance      NUMERIC(18,2),
  locked_by         BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  locked_at         TIMESTAMPTZ,
  esign_id          BIGINT        REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  notes             TEXT          CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, account_id, month),
  CHECK ((status = 'LOCKED') = (locked_by IS NOT NULL AND locked_at IS NOT NULL AND esign_id IS NOT NULL AND book_balance IS NOT NULL))
);
SELECT core.enable_audit('fin.bank_reconciliations');
SELECT core.enable_touch('fin.bank_reconciliations');
SELECT core.forbid_delete('fin.bank_reconciliations');
SELECT core.require_transition('fin.bank_reconciliations');

/** The last day of the latest LOCKED month of a bank account (NULL = none locked). */
CREATE FUNCTION fin.bank_locked_through(p_account BIGINT) RETURNS DATE LANGUAGE sql STABLE AS $$
  SELECT max((r.month + interval '1 month' - interval '1 day')::date) FROM fin.bank_reconciliations r
   WHERE r.account_id = p_account AND r.status = 'LOCKED';
$$;

-- ---------------------------------------------------------------- statement lines
CREATE TABLE fin.bank_statement_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  account_id   BIGINT        NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  txn_date     DATE          NOT NULL,
  description  TEXT          NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 300),
  reference    TEXT          CHECK (reference IS NULL OR length(btrim(reference)) BETWEEN 1 AND 100),
  amount       NUMERIC(18,2) NOT NULL CHECK (amount <> 0 AND amount <> 'NaN'::numeric),
  source       TEXT          NOT NULL CHECK (source IN ('IMPORT', 'MANUAL')),
  import_ref   TEXT          CHECK (import_ref IS NULL OR length(btrim(import_ref)) BETWEEN 1 AND 200),
  status       TEXT          NOT NULL CHECK (status IN ('ACTIVE', 'VOIDED')),
  void_reason  TEXT          CHECK (void_reason IS NULL OR length(btrim(void_reason)) BETWEEN 3 AND 500),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK ((status = 'VOIDED') = (void_reason IS NOT NULL))
);
CREATE INDEX bank_statement_lines_account_idx ON fin.bank_statement_lines (account_id, txn_date);
SELECT core.enable_audit('fin.bank_statement_lines');
SELECT core.enable_touch('fin.bank_statement_lines');
SELECT core.forbid_delete('fin.bank_statement_lines');
SELECT core.require_transition('fin.bank_statement_lines');

-- ---------------------------------------------------------------- matches
CREATE TABLE fin.bank_matches (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id  BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  account_id  BIGINT      NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  kind        TEXT        NOT NULL CHECK (kind IN ('AUTO', 'MANUAL')),
  status      TEXT        NOT NULL CHECK (status IN ('ACTIVE', 'UNDONE')),
  match_date  DATE        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT
);
CREATE INDEX bank_matches_account_idx ON fin.bank_matches (account_id, match_date);
SELECT core.enable_audit('fin.bank_matches');
SELECT core.enable_touch('fin.bank_matches');
SELECT core.forbid_delete('fin.bank_matches');
SELECT core.require_transition('fin.bank_matches');

CREATE TABLE fin.bank_match_lines (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  match_id          BIGINT        NOT NULL REFERENCES fin.bank_matches (id) ON DELETE RESTRICT,
  statement_line_id BIGINT        REFERENCES fin.bank_statement_lines (id) ON DELETE RESTRICT,
  journal_line_id   BIGINT        REFERENCES fin.journal_lines (id) ON DELETE RESTRICT,
  -- Statement: its amount. Journal: debit − credit. Set by the database.
  amount            NUMERIC(18,2) NOT NULL DEFAULT 0,
  line_date         DATE,
  is_active         BOOLEAN       NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK ((statement_line_id IS NULL) <> (journal_line_id IS NULL))
);
CREATE UNIQUE INDEX bank_match_lines_statement_active ON fin.bank_match_lines (statement_line_id) WHERE is_active AND statement_line_id IS NOT NULL;
CREATE UNIQUE INDEX bank_match_lines_journal_active ON fin.bank_match_lines (journal_line_id) WHERE is_active AND journal_line_id IS NOT NULL;
CREATE INDEX bank_match_lines_match_idx ON fin.bank_match_lines (match_id);
SELECT core.enable_audit('fin.bank_match_lines');
SELECT core.enable_touch('fin.bank_match_lines');
SELECT core.forbid_delete('fin.bank_match_lines');

-- ---------------------------------------------------------------- guards
CREATE FUNCTION fin.guard_bank_statement_lines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.reconcile') THEN
    RAISE EXCEPTION 'FORBIDDEN: bank statements are kept by the Accountant (fin.bank.reconcile)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a statement line starts ACTIVE' USING ERRCODE = 'P0001';
    END IF;
    IF NOT fin.is_bank_account(NEW.company_id, NEW.account_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: statement lines belong to a bank account (an account with posting role BANK)' USING ERRCODE = 'P0001';
    END IF;
  ELSIF (to_jsonb(NEW) - ARRAY['status', 'void_reason', 'updated_at', 'updated_by'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'void_reason', 'updated_at', 'updated_by'])
     OR NOT (OLD.status = 'ACTIVE' AND NEW.status = 'VOIDED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a statement line never changes; void it with a reason' USING ERRCODE = 'P0001';
  ELSIF EXISTS (SELECT FROM fin.bank_match_lines m WHERE m.statement_line_id = NEW.id AND m.is_active) THEN
    RAISE EXCEPTION 'IN_USE: statement line is matched; undo the match first' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.txn_date <= fin.bank_locked_through(NEW.account_id) THEN
    RAISE EXCEPTION 'RECONCILIATION_LOCKED: % is in a locked reconciliation month', to_char(NEW.txn_date, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_bank_statement_lines BEFORE INSERT OR UPDATE ON fin.bank_statement_lines
  FOR EACH ROW EXECUTE FUNCTION fin.guard_bank_statement_lines();

-- A match line: a statement line or a posted journal line of the match's bank account; amount and date from the source.
CREATE FUNCTION fin.guard_bank_match_lines() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m RECORD;
  s RECORD;
  j RECORD;
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.reconcile') THEN
    RAISE EXCEPTION 'FORBIDDEN: matching is done by the Accountant (fin.bank.reconcile)' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO m FROM fin.bank_matches WHERE id = NEW.match_id;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - ARRAY['is_active', 'updated_at', 'updated_by']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['is_active', 'updated_at', 'updated_by'])
       OR NOT (OLD.is_active AND NOT NEW.is_active AND m.status = 'UNDONE') THEN
      RAISE EXCEPTION 'RECORD_LOCKED: a match line changes only when its match is undone' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF m.status <> 'ACTIVE' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: lines are added only to an active match' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.statement_line_id IS NOT NULL THEN
    SELECT * INTO s FROM fin.bank_statement_lines WHERE id = NEW.statement_line_id;
    IF s.account_id <> m.account_id OR s.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: statement line is not an active line of this bank account' USING ERRCODE = 'P0001';
    END IF;
    NEW.amount := s.amount;
    NEW.line_date := s.txn_date;
  ELSE
    SELECT l.account_id, l.debit, l.credit, e.entry_date, e.status INTO j
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id WHERE l.id = NEW.journal_line_id;
    IF j.account_id <> m.account_id OR j.status NOT IN ('POSTED', 'REVERSED') THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: journal line is not a posted line of this bank account' USING ERRCODE = 'P0001';
    END IF;
    NEW.amount := j.debit - j.credit;
    NEW.line_date := j.entry_date;
  END IF;
  NEW.is_active := true;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_bank_match_lines BEFORE INSERT OR UPDATE ON fin.bank_match_lines
  FOR EACH ROW EXECUTE FUNCTION fin.guard_bank_match_lines();

CREATE FUNCTION fin.guard_bank_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.reconcile') THEN
    RAISE EXCEPTION 'FORBIDDEN: matching is done by the Accountant (fin.bank.reconcile)' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'ACTIVE' OR NOT fin.is_bank_account(NEW.company_id, NEW.account_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a match starts ACTIVE on a bank account' USING ERRCODE = 'P0001';
    END IF;
  ELSIF (to_jsonb(NEW) - ARRAY['status', 'updated_at', 'updated_by']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at', 'updated_by'])
     OR NOT (OLD.status = 'ACTIVE' AND NEW.status = 'UNDONE') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a match is only undone' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.match_date <= fin.bank_locked_through(NEW.account_id) THEN
    RAISE EXCEPTION 'RECONCILIATION_LOCKED: a match dated % falls in a locked reconciliation month', to_char(NEW.match_date, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_bank_matches BEFORE INSERT OR UPDATE ON fin.bank_matches FOR EACH ROW EXECUTE FUNCTION fin.guard_bank_matches();

-- At commit: an active match has lines, its lines add up (statement = book), and it is dated by its latest line.
CREATE FUNCTION fin.check_bank_match() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m RECORD;
  t RECORD;
BEGIN
  SELECT * INTO m FROM fin.bank_matches WHERE id = NEW.id;
  IF m.status <> 'ACTIVE' THEN
    IF EXISTS (SELECT FROM fin.bank_match_lines WHERE match_id = m.id AND is_active) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: an undone match keeps no active lines' USING ERRCODE = 'P0001';
    END IF;
    RETURN NULL;
  END IF;
  SELECT count(*) AS n,
         coalesce(sum(amount) FILTER (WHERE statement_line_id IS NOT NULL), 0) AS bank,
         coalesce(sum(amount) FILTER (WHERE journal_line_id IS NOT NULL), 0) AS book,
         max(line_date) AS last_date
    INTO t FROM fin.bank_match_lines WHERE match_id = m.id;
  IF t.n = 0 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a match needs at least one line' USING ERRCODE = 'P0001';
  END IF;
  IF t.bank <> t.book THEN
    RAISE EXCEPTION 'MATCH_AMOUNT_MISMATCH: statement lines total % but book lines total %', t.bank, t.book USING ERRCODE = 'P0001';
  END IF;
  IF m.match_date <> t.last_date THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a match is dated by its latest line (%)', to_char(t.last_date, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_bank_match AFTER INSERT OR UPDATE ON fin.bank_matches
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.check_bank_match();

-- ---------------------------------------------------------------- figures
-- As at a month end: book balance, the reconciling items (lines dated on or before it not matched by then: a match
-- counts from its date), the statement lines of the month.
CREATE FUNCTION fin.bank_rec_figures(p_account BIGINT, p_month DATE)
RETURNS TABLE (book_balance NUMERIC, uncleared_book NUMERIC, uncleared_statement NUMERIC, month_statement NUMERIC)
LANGUAGE sql STABLE AS $$
  WITH bounds AS (SELECT (p_month + interval '1 month' - interval '1 day')::date AS month_end),
  book AS (
    SELECT l.id, l.debit - l.credit AS amount, e.entry_date
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id, bounds b
     WHERE l.account_id = p_account AND e.status IN ('POSTED', 'REVERSED') AND e.entry_date <= b.month_end
  ),
  stmt AS (
    SELECT s.id, s.amount, s.txn_date FROM fin.bank_statement_lines s, bounds b
     WHERE s.account_id = p_account AND s.status = 'ACTIVE' AND s.txn_date <= b.month_end
  ),
  cleared AS (
    SELECT ml.statement_line_id, ml.journal_line_id FROM fin.bank_match_lines ml JOIN fin.bank_matches m ON m.id = ml.match_id, bounds b
     WHERE m.account_id = p_account AND m.status = 'ACTIVE' AND ml.is_active AND m.match_date <= b.month_end
  )
  SELECT (SELECT coalesce(sum(amount), 0) FROM book),
         (SELECT coalesce(sum(amount), 0) FROM book WHERE id NOT IN (SELECT journal_line_id FROM cleared WHERE journal_line_id IS NOT NULL)),
         (SELECT coalesce(sum(amount), 0) FROM stmt WHERE id NOT IN (SELECT statement_line_id FROM cleared WHERE statement_line_id IS NOT NULL)),
         (SELECT coalesce(sum(amount), 0) FROM stmt WHERE txn_date >= p_month);
$$;

-- Reconciliations: the Accountant records the statement balances while OPEN; the Finance Manager locks.
CREATE FUNCTION fin.guard_bank_reconciliations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev RECORD;
  has_prev BOOLEAN;
  f RECORD;
  month_end DATE := (NEW.month + interval '1 month' - interval '1 day')::date;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.reconcile') THEN
      RAISE EXCEPTION 'FORBIDDEN: reconciliations are prepared by the Accountant (fin.bank.reconcile)' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status <> 'OPEN' OR NOT fin.is_bank_account(NEW.company_id, NEW.account_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a reconciliation starts OPEN on a bank account' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.month <= fin.bank_locked_through(NEW.account_id) THEN
      RAISE EXCEPTION 'RECONCILIATION_LOCKED: that month is already locked' USING ERRCODE = 'P0001';
    END IF;
  ELSIF OLD.status = 'LOCKED' THEN
    RAISE EXCEPTION 'RECONCILIATION_LOCKED: a locked reconciliation never changes' USING ERRCODE = 'P0001';
  ELSIF NEW.status = 'OPEN' THEN
    IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.reconcile') THEN
      RAISE EXCEPTION 'FORBIDDEN: reconciliations are prepared by the Accountant (fin.bank.reconcile)' USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.company_id, NEW.account_id, NEW.month) IS DISTINCT FROM (OLD.company_id, OLD.account_id, OLD.month) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: a reconciliation keeps its account and month' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  -- The opening balance is the previous locked closing balance (the first reconciliation of an account states its own).
  SELECT r.statement_closing, r.status INTO prev FROM fin.bank_reconciliations r
   WHERE r.account_id = NEW.account_id AND r.month < NEW.month AND r.id IS DISTINCT FROM NEW.id ORDER BY r.month DESC LIMIT 1;
  has_prev := FOUND;
  IF has_prev AND NEW.statement_opening <> prev.statement_closing THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the opening balance must be the previous month''s closing balance (%)', prev.statement_closing USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'LOCKED' THEN
    IF NOT core.user_holds_key(core.current_user_id(), 'fin.bank.lock') THEN
      RAISE EXCEPTION 'FORBIDDEN: a reconciled month is locked by the Finance Manager (fin.bank.lock)' USING ERRCODE = 'P0001';
    END IF;
    IF (to_jsonb(NEW) - ARRAY['status', 'book_balance', 'locked_by', 'locked_at', 'esign_id', 'updated_at', 'updated_by'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'book_balance', 'locked_by', 'locked_at', 'esign_id', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: locking changes nothing else' USING ERRCODE = 'P0001';
    END IF;
    IF month_end >= core.today() THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a month is locked after it has ended' USING ERRCODE = 'P0001';
    END IF;
    IF has_prev AND prev.status <> 'LOCKED' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: lock the previous month first' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO f FROM fin.bank_rec_figures(NEW.account_id, NEW.month);
    IF NEW.statement_opening + f.month_statement <> NEW.statement_closing THEN
      RAISE EXCEPTION 'RECONCILIATION_NOT_BALANCED: opening % + statement lines % <> closing %', NEW.statement_opening, f.month_statement, NEW.statement_closing USING ERRCODE = 'P0001';
    END IF;
    IF NEW.statement_closing + f.uncleared_book <> f.book_balance + f.uncleared_statement THEN
      RAISE EXCEPTION 'RECONCILIATION_NOT_BALANCED: adjusted bank % <> adjusted book %', NEW.statement_closing + f.uncleared_book, f.book_balance + f.uncleared_statement USING ERRCODE = 'P0001';
    END IF;
    IF NEW.book_balance IS DISTINCT FROM f.book_balance THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the locked book balance must be %', f.book_balance USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT FROM core.e_signatures e WHERE e.id = NEW.esign_id AND e.user_id = core.current_user_id()) THEN
      RAISE EXCEPTION 'ESIGN_FAILED: locking needs the locker''s e-signature' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_bank_reconciliations BEFORE INSERT OR UPDATE ON fin.bank_reconciliations
  FOR EACH ROW EXECUTE FUNCTION fin.guard_bank_reconciliations();

-- Nothing posts to a bank account in a locked month (checked when the entry posts; its lines are written while DRAFT).
CREATE FUNCTION fin.guard_bank_locked_posting() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  hit RECORD;
BEGIN
  SELECT a.code, fin.bank_locked_through(l.account_id) AS through INTO hit
    FROM fin.journal_lines l JOIN fin.accounts a ON a.id = l.account_id
   WHERE l.entry_id = NEW.id AND NEW.entry_date <= fin.bank_locked_through(l.account_id) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'RECONCILIATION_LOCKED: bank account % is reconciled and locked through %; post on a later date', hit.code,
      to_char(hit.through, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_bank_locked_posting BEFORE UPDATE OF status ON fin.journal_entries
  FOR EACH ROW WHEN (OLD.status = 'DRAFT' AND NEW.status = 'POSTED') EXECUTE FUNCTION fin.guard_bank_locked_posting();

-- References a book line can be matched by: the journal number and its source document's number and bank reference.
CREATE FUNCTION fin.bank_book_refs(p_entry BIGINT) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
  SELECT array_remove(ARRAY[
    j.doc_no,
    (SELECT d.doc_no FROM fin.ar_documents d WHERE d.journal_id = j.id OR d.reverse_journal_id = j.id LIMIT 1),
    (SELECT d.bank_reference FROM fin.ar_documents d WHERE d.journal_id = j.id OR d.reverse_journal_id = j.id LIMIT 1),
    (SELECT p.doc_no FROM purch.vendor_payments p WHERE j.source_type = 'VENDOR_PAYMENT' AND p.id = j.source_id),
    (SELECT p.reference FROM purch.vendor_payments p WHERE j.source_type = 'VENDOR_PAYMENT' AND p.id = j.source_id),
    (SELECT lp.reference FROM purch.lc_postings lp WHERE lp.journal_id = j.id LIMIT 1),
    (SELECT o.doc_no FROM fin.journal_entries o WHERE o.id = j.reversal_of)
  ], NULL)
  FROM fin.journal_entries j WHERE j.id = p_entry;
$$;
