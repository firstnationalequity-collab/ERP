-- 0091_fixed_assets (owner 2026-12-04, FIN-06: fixed assets).
--
-- Finance keeps asset categories (fin.master.manage): depreciation method (STRAIGHT_LINE on cost less residual value,
-- or REDUCING_BALANCE on the net book value), an annual rate, and three accounts: cost and accumulated depreciation
-- (ASSET, each used by one category only, so the balance sheet shows the categories) and depreciation expense.
-- Method, rate and accounts are fixed once an asset of the category is capitalised.
--
-- The Accountant (fin.asset.manage) registers an asset FA-{SEQ:5}: DRAFT → ACTIVE (capitalised: journal
-- ASSET_ACQUISITION Dr cost / Cr accumulated depreciation (opening, for an asset brought in with history) / Cr fixed
-- asset clearing, on an open-period date) → DISPOSED; or DRAFT → CANCELLED.
-- Depreciation runs once per month (fiscal period; idempotent): the run for a period depreciates every ACTIVE asset for
-- each month from its depreciation start (or the month after its last depreciated month) up to the period's month, one
-- line per asset and month, and posts one DEPRECIATION journal on the period's last day (Dr expense / Cr accumulated
-- depreciation, per category). Never below the residual value. Only the latest run can be reversed (Finance Manager,
-- e-signature), and no run is made for a period before the latest POSTED run.
-- Disposal (Finance Manager, fin.asset.dispose, e-signature): on a date after the last depreciated month, proceeds
-- ≥ 0, ASSET_DISPOSAL Dr accumulated depreciation, Dr Bank (proceeds), Dr loss / Cr gain, Cr cost.
-- Accounts are placeholders (Finance to confirm), seeded with the categories.


-- ---------------------------------------------------------------- categories
CREATE TABLE fin.asset_categories (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT       NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  code                TEXT         NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,29}$'),
  name                TEXT         NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  method              TEXT         NOT NULL CHECK (method IN ('STRAIGHT_LINE', 'REDUCING_BALANCE')),
  rate_pct            NUMERIC(9,4) NOT NULL CHECK (rate_pct > 0 AND rate_pct <= 100),   -- per year
  cost_account_id     BIGINT       NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  accum_account_id    BIGINT       NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  expense_account_id  BIGINT       NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  is_active           BOOLEAN      NOT NULL DEFAULT true,
  is_placeholder      BOOLEAN      NOT NULL DEFAULT false,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_by          BIGINT       NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_by          BIGINT       NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, code),
  UNIQUE (company_id, cost_account_id),
  UNIQUE (company_id, accum_account_id),
  CHECK (cost_account_id <> accum_account_id)
);
SELECT core.enable_audit('fin.asset_categories');
SELECT core.enable_touch('fin.asset_categories');
SELECT core.forbid_delete('fin.asset_categories');

-- A category's cost / accumulated depreciation accounts are postable ASSET accounts used by no other category in either
-- role; the expense account is a postable EXPENSE account. Method, rate and accounts are fixed once an asset of the
-- category is capitalised; a category with ACTIVE assets is not deactivated.
CREATE FUNCTION fin.guard_asset_categories() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  used BOOLEAN;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM fin.accounts a WHERE a.id = NEW.cost_account_id AND a.type = 'ASSET' AND a.is_postable AND a.company_id = NEW.company_id)
     OR NOT EXISTS (SELECT 1 FROM fin.accounts a WHERE a.id = NEW.accum_account_id AND a.type = 'ASSET' AND a.is_postable AND a.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: cost and accumulated depreciation are postable ASSET accounts' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM fin.accounts a WHERE a.id = NEW.expense_account_id AND a.type = 'EXPENSE' AND a.is_postable AND a.company_id = NEW.company_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: depreciation expense is a postable EXPENSE account' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM fin.asset_categories c WHERE c.company_id = NEW.company_id AND c.id IS DISTINCT FROM NEW.id
              AND (c.cost_account_id IN (NEW.cost_account_id, NEW.accum_account_id) OR c.accum_account_id IN (NEW.cost_account_id, NEW.accum_account_id))) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: each asset category has its own cost and accumulated depreciation accounts' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    used := EXISTS (SELECT 1 FROM fin.fixed_assets f WHERE f.category_id = NEW.id AND f.status IN ('ACTIVE', 'DISPOSED'));
    IF used AND (NEW.method, NEW.rate_pct, NEW.cost_account_id, NEW.accum_account_id, NEW.expense_account_id)
                 IS DISTINCT FROM (OLD.method, OLD.rate_pct, OLD.cost_account_id, OLD.accum_account_id, OLD.expense_account_id) THEN
      RAISE EXCEPTION 'IN_USE: category % has capitalised assets; its method, rate and accounts no longer change', OLD.code USING ERRCODE = 'P0001';
    END IF;
    IF OLD.is_active AND NOT NEW.is_active AND EXISTS (SELECT 1 FROM fin.fixed_assets f WHERE f.category_id = NEW.id AND f.status IN ('DRAFT', 'ACTIVE')) THEN
      RAISE EXCEPTION 'IN_USE: category % has draft or active assets', OLD.code USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------- assets
CREATE TABLE fin.fixed_assets (
  id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id             BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no                 TEXT          NOT NULL,
  name                   TEXT          NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
  category_id            BIGINT        NOT NULL REFERENCES fin.asset_categories (id) ON DELETE RESTRICT,
  location               TEXT          CHECK (location IS NULL OR length(location) <= 120),
  serial_no              TEXT          CHECK (serial_no IS NULL OR length(serial_no) <= 120),
  vendor_id              BIGINT        REFERENCES master.vendors (id) ON DELETE RESTRICT,
  acquisition_date       DATE          NOT NULL,
  in_service_date        DATE          NOT NULL,
  depreciation_start     DATE          NOT NULL,     -- first month depreciated (first day of the month)
  cost                   NUMERIC(18,2) NOT NULL CHECK (cost > 0),
  residual_value         NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (residual_value >= 0),
  opening_accumulated    NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (opening_accumulated >= 0),   -- brought in with history
  notes                  TEXT          CHECK (notes IS NULL OR length(notes) <= 1000),
  status                 TEXT          NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'DISPOSED', 'CANCELLED')),
  capitalisation_date    DATE,
  acquisition_journal_id BIGINT        REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,
  disposal_date          DATE,
  disposal_proceeds      NUMERIC(18,2) CHECK (disposal_proceeds >= 0),
  accumulated_at_disposal NUMERIC(18,2),
  disposal_gain          NUMERIC(18,2),          -- negative = loss
  disposal_reason        TEXT,
  disposal_journal_id    BIGINT        REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,
  disposed_by            BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by             BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by             BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  CHECK (in_service_date >= acquisition_date),
  CHECK (depreciation_start = date_trunc('month', depreciation_start)::date AND depreciation_start >= date_trunc('month', in_service_date)::date),
  CHECK (residual_value + opening_accumulated <= cost),
  CHECK ((status IN ('ACTIVE', 'DISPOSED')) = (capitalisation_date IS NOT NULL AND acquisition_journal_id IS NOT NULL)),
  CHECK ((status = 'DISPOSED') = (disposal_date IS NOT NULL AND disposal_proceeds IS NOT NULL AND accumulated_at_disposal IS NOT NULL
                                  AND disposal_gain IS NOT NULL AND disposal_reason IS NOT NULL AND disposal_journal_id IS NOT NULL AND disposed_by IS NOT NULL))
);
CREATE INDEX fixed_assets_category_idx ON fin.fixed_assets (category_id, status);
SELECT core.enable_audit('fin.fixed_assets');
SELECT core.enable_touch('fin.fixed_assets');
SELECT core.forbid_delete('fin.fixed_assets');
SELECT core.require_transition('fin.fixed_assets');

CREATE TRIGGER guard_asset_categories BEFORE INSERT OR UPDATE ON fin.asset_categories
  FOR EACH ROW EXECUTE FUNCTION fin.guard_asset_categories();

-- ---------------------------------------------------------------- depreciation runs
CREATE TABLE fin.depreciation_runs (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id       BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  period_id        BIGINT        NOT NULL REFERENCES core.fiscal_periods (id) ON DELETE RESTRICT,
  period_month     DATE          NOT NULL CHECK (period_month = date_trunc('month', period_month)::date),
  run_date         DATE          NOT NULL,          -- the journal date: the period's last day
  total            NUMERIC(18,2) NOT NULL CHECK (total >= 0),
  journal_id       BIGINT        REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,   -- NULL when nothing was due
  status           TEXT          NOT NULL CHECK (status IN ('POSTED', 'REVERSED')),
  reversed_by      BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  reversed_at      TIMESTAMPTZ,
  reversal_date    DATE,
  reversal_reason  TEXT,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by       BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK ((total = 0) = (journal_id IS NULL)),
  CHECK ((status = 'REVERSED') = (reversed_by IS NOT NULL AND reversed_at IS NOT NULL AND reversal_date IS NOT NULL AND reversal_reason IS NOT NULL))
);
-- One POSTED run per month: a second request for the month returns the first (idempotent).
CREATE UNIQUE INDEX depreciation_runs_month_uq ON fin.depreciation_runs (company_id, period_month) WHERE status = 'POSTED';
SELECT core.enable_audit('fin.depreciation_runs');
SELECT core.enable_touch('fin.depreciation_runs');
SELECT core.forbid_delete('fin.depreciation_runs');
SELECT core.require_transition('fin.depreciation_runs');

CREATE TABLE fin.depreciation_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  run_id       BIGINT        NOT NULL REFERENCES fin.depreciation_runs (id) ON DELETE RESTRICT,
  asset_id     BIGINT        NOT NULL REFERENCES fin.fixed_assets (id) ON DELETE RESTRICT,
  month        DATE          NOT NULL CHECK (month = date_trunc('month', month)::date),
  amount       NUMERIC(18,2) NOT NULL CHECK (amount > 0),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (run_id, asset_id, month)
);
CREATE INDEX depreciation_lines_asset_idx ON fin.depreciation_lines (asset_id, month);
SELECT core.enable_audit('fin.depreciation_lines');
SELECT core.make_append_only('fin.depreciation_lines');

-- Accumulated depreciation of an asset: opening + the lines of POSTED runs.
CREATE FUNCTION fin.asset_accumulated(p_asset BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT f.opening_accumulated + coalesce((
    SELECT sum(l.amount) FROM fin.depreciation_lines l JOIN fin.depreciation_runs r ON r.id = l.run_id
     WHERE l.asset_id = p_asset AND r.status = 'POSTED'), 0)
    FROM fin.fixed_assets f WHERE f.id = p_asset;
$$;

-- The last month depreciated by a POSTED run (NULL: none).
CREATE FUNCTION fin.asset_depreciated_to(p_asset BIGINT) RETURNS DATE
LANGUAGE sql STABLE AS $$
  SELECT max(l.month) FROM fin.depreciation_lines l JOIN fin.depreciation_runs r ON r.id = l.run_id
   WHERE l.asset_id = p_asset AND r.status = 'POSTED';
$$;

-- ---------------------------------------------------------------- guards

-- An asset starts DRAFT and is edited only then. Capitalising names its own POSTED ASSET_ACQUISITION journal (source
-- FIXED_ASSET, same date, total = cost) on an active category; disposing names its ASSET_DISPOSAL journal on the
-- disposal date, after every depreciated month, with accumulated depreciation and gain as of then. DISPOSED and
-- CANCELLED never change.
CREATE FUNCTION fin.guard_fixed_assets() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  j      RECORD;
  dep_to DATE;
  ok     BOOLEAN;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an asset starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    SELECT is_active INTO ok FROM fin.asset_categories WHERE id = NEW.category_id AND company_id = NEW.company_id;
    IF ok IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the asset category is not active' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('DISPOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: asset % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'DRAFT'
     AND (NEW.doc_no, NEW.name, NEW.category_id, NEW.location, NEW.serial_no, NEW.vendor_id, NEW.acquisition_date, NEW.in_service_date,
          NEW.depreciation_start, NEW.cost, NEW.residual_value, NEW.opening_accumulated, NEW.notes, NEW.capitalisation_date, NEW.acquisition_journal_id)
         IS DISTINCT FROM
         (OLD.doc_no, OLD.name, OLD.category_id, OLD.location, OLD.serial_no, OLD.vendor_id, OLD.acquisition_date, OLD.in_service_date,
          OLD.depreciation_start, OLD.cost, OLD.residual_value, OLD.opening_accumulated, OLD.notes, OLD.capitalisation_date, OLD.acquisition_journal_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: asset % is capitalised; its register entry no longer changes', OLD.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'DRAFT' AND NEW.status = 'ACTIVE' THEN
    SELECT is_active INTO ok FROM fin.asset_categories WHERE id = NEW.category_id;
    IF ok IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the asset category is not active' USING ERRCODE = 'P0001';
    END IF;
    SELECT e.event, e.status, e.source_type, e.source_id, e.entry_date,
           (SELECT sum(l.debit) FROM fin.journal_lines l WHERE l.entry_id = e.id) AS total
      INTO j FROM fin.journal_entries e WHERE e.id = NEW.acquisition_journal_id;
    IF j.status IS DISTINCT FROM 'POSTED' OR j.event IS DISTINCT FROM 'ASSET_ACQUISITION' OR j.source_type <> 'FIXED_ASSET'
       OR j.source_id IS DISTINCT FROM NEW.id OR j.entry_date <> NEW.capitalisation_date OR j.total <> NEW.cost THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: capitalising names the asset''s own posted acquisition journal of the same date and cost' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.capitalisation_date < NEW.acquisition_date THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: an asset is capitalised on or after its acquisition date' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF OLD.status = 'ACTIVE' AND NEW.status = 'DISPOSED' THEN
    dep_to := fin.asset_depreciated_to(NEW.id);
    IF NEW.disposal_date < NEW.capitalisation_date OR (dep_to IS NOT NULL AND date_trunc('month', NEW.disposal_date)::date <= dep_to) THEN
      RAISE EXCEPTION 'DEPRECIATED_PAST_DISPOSAL: asset % is depreciated to %; dispose after that month (or reverse the later runs)', NEW.doc_no, dep_to
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.accumulated_at_disposal <> fin.asset_accumulated(NEW.id)
       OR NEW.disposal_gain <> NEW.disposal_proceeds - (NEW.cost - NEW.accumulated_at_disposal) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the disposal records the accumulated depreciation and gain of the disposal date' USING ERRCODE = 'P0001';
    END IF;
    SELECT e.event, e.status, e.source_type, e.source_id, e.entry_date,
           (SELECT sum(l.credit) FROM fin.journal_lines l WHERE l.entry_id = e.id) AS total
      INTO j FROM fin.journal_entries e WHERE e.id = NEW.disposal_journal_id;
    IF j.status IS DISTINCT FROM 'POSTED' OR j.event IS DISTINCT FROM 'ASSET_DISPOSAL' OR j.source_type <> 'FIXED_ASSET'
       OR j.source_id IS DISTINCT FROM NEW.id OR j.entry_date <> NEW.disposal_date
       OR j.total <> NEW.cost + greatest(NEW.disposal_gain, 0) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: disposing names the asset''s own posted disposal journal of the same date' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.disposal_date IS DISTINCT FROM OLD.disposal_date OR NEW.disposal_journal_id IS DISTINCT FROM OLD.disposal_journal_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: disposal fields are written when the asset is disposed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_fixed_assets BEFORE INSERT OR UPDATE ON fin.fixed_assets
  FOR EACH ROW EXECUTE FUNCTION fin.guard_fixed_assets();

-- A run is created POSTED for a month not before the latest POSTED run; it only moves to REVERSED, and only while it is
-- the latest POSTED run and none of its assets has been disposed since.
CREATE FUNCTION fin.guard_depreciation_runs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  latest DATE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'POSTED' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a depreciation run is created POSTED' USING ERRCODE = 'P0001';
    END IF;
    PERFORM pg_advisory_xact_lock(91, NEW.company_id::int);
    SELECT max(period_month) INTO latest FROM fin.depreciation_runs WHERE company_id = NEW.company_id AND status = 'POSTED';
    IF latest IS NOT NULL AND NEW.period_month < latest THEN
      RAISE EXCEPTION 'RUN_OUT_OF_ORDER: depreciation is already run for %; reverse the later runs first', to_char(latest, 'MM-YYYY')
        USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.fiscal_periods p WHERE p.id = NEW.period_id AND p.company_id = NEW.company_id
                    AND p.start_date <= NEW.period_month AND p.end_date = NEW.run_date AND date_trunc('month', p.end_date)::date = NEW.period_month) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a run is made for one month-long fiscal period, dated its last day' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'REVERSED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a reversed depreciation run never changes' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.period_id, NEW.period_month, NEW.run_date, NEW.total, NEW.journal_id) IS DISTINCT FROM (OLD.period_id, OLD.period_month, OLD.run_date, OLD.total, OLD.journal_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a posted depreciation run never changes; reverse it' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'REVERSED' THEN
    IF EXISTS (SELECT 1 FROM fin.depreciation_runs r WHERE r.company_id = OLD.company_id AND r.status = 'POSTED' AND r.period_month > OLD.period_month) THEN
      RAISE EXCEPTION 'RUN_OUT_OF_ORDER: reverse the later depreciation runs first' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM fin.depreciation_lines l JOIN fin.fixed_assets f ON f.id = l.asset_id WHERE l.run_id = OLD.id AND f.status = 'DISPOSED') THEN
      RAISE EXCEPTION 'IN_USE: an asset of this run has been disposed since' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_depreciation_runs BEFORE INSERT OR UPDATE ON fin.depreciation_runs
  FOR EACH ROW EXECUTE FUNCTION fin.guard_depreciation_runs();

-- A line belongs to a POSTED run of a month on or after the line's month, for an ACTIVE asset from its depreciation
-- start, once per asset and month, and never takes the asset below its residual value.
CREATE FUNCTION fin.guard_depreciation_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r RECORD;
  f RECORD;
BEGIN
  SELECT status, period_month, company_id INTO r FROM fin.depreciation_runs WHERE id = NEW.run_id;
  SELECT * INTO f FROM fin.fixed_assets WHERE id = NEW.asset_id;
  IF r.status IS DISTINCT FROM 'POSTED' OR NEW.month > r.period_month OR f.company_id <> r.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a depreciation line belongs to a posted run of its month or later' USING ERRCODE = 'P0001';
  END IF;
  IF f.status <> 'ACTIVE' OR NEW.month < f.depreciation_start THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: asset % is not depreciated for %', f.doc_no, to_char(NEW.month, 'MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM fin.depreciation_lines l JOIN fin.depreciation_runs x ON x.id = l.run_id
              WHERE l.asset_id = NEW.asset_id AND l.month = NEW.month AND x.status = 'POSTED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: asset % is already depreciated for %', f.doc_no, to_char(NEW.month, 'MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  IF fin.asset_accumulated(NEW.asset_id) + NEW.amount > f.cost - f.residual_value THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: asset % would be depreciated below its residual value', f.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_depreciation_lines BEFORE INSERT ON fin.depreciation_lines
  FOR EACH ROW EXECUTE FUNCTION fin.guard_depreciation_lines();

-- At commit: a POSTED run's lines add up to its total, and its journal is a POSTED DEPRECIATION journal of its period
-- (source DEPRECIATION_RUN / the period), on the run date, for that total, named by no other run.
CREATE FUNCTION fin.check_depreciation_run() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  run  RECORD;
  j    RECORD;
  sum_lines NUMERIC;
BEGIN
  SELECT * INTO run FROM fin.depreciation_runs WHERE id = NEW.id;
  IF run.status <> 'POSTED' THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(amount), 0) INTO sum_lines FROM fin.depreciation_lines WHERE run_id = run.id;
  IF sum_lines <> run.total THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: depreciation run lines (%) differ from its total (%)', sum_lines, run.total USING ERRCODE = 'P0001';
  END IF;
  IF run.journal_id IS NOT NULL THEN
    SELECT e.event, e.status, e.source_type, e.source_id, e.entry_date,
           (SELECT sum(l.debit) FROM fin.journal_lines l WHERE l.entry_id = e.id) AS total
      INTO j FROM fin.journal_entries e WHERE e.id = run.journal_id;
    IF j.status IS DISTINCT FROM 'POSTED' OR j.event IS DISTINCT FROM 'DEPRECIATION' OR j.source_type <> 'DEPRECIATION_RUN'
       OR j.source_id IS DISTINCT FROM run.period_id OR j.entry_date <> run.run_date OR j.total <> run.total THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a depreciation run names its own posted journal of the run date and total' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM fin.depreciation_runs x WHERE x.journal_id = run.journal_id AND x.id <> run.id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a journal belongs to one depreciation run' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_depreciation_run AFTER INSERT ON fin.depreciation_runs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.check_depreciation_run();

-- ---------------------------------------------------------------- posting events and roles (generated from enums.ts)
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
  'ASSET_ACQUISITION', 'DEPRECIATION', 'ASSET_DISPOSAL'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_event_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE',
  'MATERIAL_ISSUE', 'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH',
  'SALES_RETURN_RECEIPT', 'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT',
  'LOT_DESTROYED', 'LOT_RETURNED', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST',
  'INVENTORY_RECLASS', 'LC_MARGIN_DEPOSIT', 'LC_BANK_CHARGES', 'LC_RETIREMENT', 'LC_MARGIN_REFUND',
  'ASSET_ACQUISITION', 'DEPRECIATION', 'ASSET_DISPOSAL'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_account_role_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_account_role_check CHECK (account_role IN (
  'INVENTORY', 'GRNI', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'ADVANCE_TAX', 'ACCOUNTS_PAYABLE',
  'BANK', 'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE', 'WIP', 'LABOUR_ABSORBED', 'OVERHEAD_ABSORBED', 'COGS',
  'ACCOUNTS_RECEIVABLE', 'SALES_REVENUE', 'CONVERSION_REVENUE', 'OUTPUT_TAX', 'WHT_RECEIVABLE', 'INVENTORY_LOSS',
  'INVENTORY_GAIN', 'REJECTION_WRITE_OFF', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE_EXPENSE', 'PRODUCTION_VARIANCE',
  'TOLL_MANUFACTURING_COST', 'LC_MARGIN', 'LC_BANK_CHARGES', 'LC_RETIREMENT_CLEARING', 'FIXED_ASSET_COST',
  'ACCUMULATED_DEPRECIATION', 'DEPRECIATION_EXPENSE', 'FIXED_ASSET_CLEARING', 'ASSET_DISPOSAL_GAIN',
  'ASSET_DISPOSAL_LOSS'));
