-- 0059 · M6 task 6 · Cost rates per production line; batch close (architecture §4 IN_PROCESS → AWAITING_QA, §6
-- "Conversion absorbed at batch close", "FG cost adjustment at batch close", "Actual batch cost"; owner Q8, Q11, Q13;
-- owner 2026-12-01 toll batch close).
--
--   fin.cost_rates: dated rates per production line, kept by the Finance Manager (fin.cost_rate.manage):
--     machine-hour rate and labour-hour rate (NUMERIC(18,6)), overhead % (NUMERIC(9,4)) applied to machine + labour
--     (decisions 2026-12-01 M6 defaults). A rate starts today or later; once in force (from today or earlier) it never
--     changes (COST_RATE_IN_FORCE) — a later rate replaces it. A batch is costed at the rates in force on its close date.
--   Posting events: PRODUCTION_VARIANCE (Dr production variance / Cr WIP, or the reverse; owner Q11) when the FG lot
--     is empty at close (LOT_EMPTY), and TOLL_BATCH_COST (Dr cost of toll manufacturing / Cr WIP; owner 2026-12-01).
--   prod.batch_closes: the close of a batch, written by the Production Manager's approval of the BATCH_CLOSE request
--     (Supervisor submits, prod.batch.close; Production Manager approves with e-signature, prod.batch.approve_close).
--     Cost breakdown: materials (own lots, net of returns) + machine + labour + overhead = batch cost.
--       Own batch: conversion absorbed (CONVERSION_ABSORB, Dr WIP / Cr labour absorbed, machine overhead absorbed);
--         batch cost − value booked at output goes onto the FG lot (value-only row BATCH_CLOSE + FG_COST_ADJUSTMENT), or
--         to production variance when the lot holds nothing.
--       Toll batch: conversion absorbed; ALBERT material left in WIP + conversion → cost of toll manufacturing; the FG
--         lot stays at zero value.
--     Either way the batch's WIP is zero after the close (checked here) and the FG lot's batch is marked closed.
--   prod.batch_close_resources: one row per signed stage: line, hours, the rate row used, the stage's costs
--     (each rounded half-up to 2 decimals; overhead on the rounded machine + labour).
--   IN_PROCESS → AWAITING_QA: only with the close written, its BATCH_CLOSE approval APPROVED, the output verified and
--     in its yield range (until deviations exist, M7), every issue verified, the FG lot's batch closed and WIP zero.

-- ---------------------------------------------------------------- cost rates

CREATE TABLE fin.cost_rates (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  production_line_id  BIGINT        NOT NULL REFERENCES master.production_lines (id) ON DELETE RESTRICT,
  effective_from      DATE          NOT NULL,
  machine_rate        NUMERIC(18,6) NOT NULL CHECK (machine_rate >= 0),
  labour_rate         NUMERIC(18,6) NOT NULL CHECK (labour_rate >= 0),
  overhead_pct        NUMERIC(9,4)  NOT NULL CHECK (overhead_pct >= 0 AND overhead_pct <= 1000),
  notes               TEXT          CHECK (notes IS NULL OR length(notes) <= 500),
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, production_line_id, effective_from)
);
CREATE INDEX cost_rates_line_idx ON fin.cost_rates (production_line_id, effective_from DESC);
SELECT core.enable_audit('fin.cost_rates');
SELECT core.enable_touch('fin.cost_rates');
SELECT core.forbid_delete('fin.cost_rates');

CREATE FUNCTION fin.guard_cost_rates() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM master.production_lines WHERE id = NEW.production_line_id AND company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the production line is not this company''s' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.effective_from < core.today() THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a cost rate starts today or later, never in the past' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.effective_from <= core.today() THEN
    RAISE EXCEPTION 'COST_RATE_IN_FORCE: the rate from % is in force and never changes; enter a new rate from a later date',
      to_char(OLD.effective_from, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.company_id, NEW.production_line_id, NEW.effective_from) IS DISTINCT FROM (OLD.company_id, OLD.production_line_id, OLD.effective_from) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a cost rate''s line and start date never change' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_cost_rates BEFORE INSERT OR UPDATE ON fin.cost_rates
  FOR EACH ROW EXECUTE FUNCTION fin.guard_cost_rates();

-- ---------------------------------------------------------------- posting events PRODUCTION_VARIANCE, TOLL_BATCH_COST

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
  'SALES_INVOICE', 'TOLL_INVOICE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST'));
ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_event_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE', 'MATERIAL_ISSUE',
  'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH', 'SALES_RETURN_RECEIPT',
  'SALES_INVOICE', 'TOLL_INVOICE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST'));
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_account_role_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_account_role_check CHECK (account_role IN (
  'INVENTORY', 'GRNI', 'PRICE_VARIANCE', 'LANDED_COST_CLEARING', 'INPUT_TAX', 'ADVANCE_TAX', 'ACCOUNTS_PAYABLE', 'BANK',
  'WHT_PAYABLE', 'EXCHANGE_DIFFERENCE', 'WIP', 'LABOUR_ABSORBED', 'OVERHEAD_ABSORBED', 'COGS', 'ACCOUNTS_RECEIVABLE',
  'SALES_REVENUE', 'CONVERSION_REVENUE', 'OUTPUT_TAX', 'WHT_RECEIVABLE', 'INVENTORY_LOSS',
  'INVENTORY_GAIN', 'REJECTION_WRITE_OFF', 'ROUNDING_DIFFERENCE', 'QC_SAMPLE_EXPENSE', 'PRODUCTION_VARIANCE',
  'TOLL_MANUFACTURING_COST'));

-- ---------------------------------------------------------------- the batch's WIP balance

-- Σ (debit − credit) of the batch's lines on the accounts the WIP role maps to, in posted (or reversed) journals.
CREATE FUNCTION prod.batch_wip_balance(p_order BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(l.debit - l.credit), 0)
    FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
   WHERE l.production_order_id = p_order AND e.status IN ('POSTED', 'REVERSED')
     AND l.account_id IN (SELECT account_id FROM fin.posting_rules WHERE account_role = 'WIP')
$$;

-- ---------------------------------------------------------------- batch close record

CREATE TABLE prod.batch_closes (
  id                      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id              BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id                BIGINT        NOT NULL UNIQUE REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  approval_id             BIGINT        NOT NULL REFERENCES core.approvals (id) ON DELETE RESTRICT,
  lot_id                  BIGINT        NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  close_date              DATE          NOT NULL,
  is_toll                 BOOLEAN       NOT NULL,
  materials_cost          NUMERIC(18,2) NOT NULL CHECK (materials_cost >= 0),
  machine_cost            NUMERIC(18,2) NOT NULL CHECK (machine_cost >= 0),
  labour_cost             NUMERIC(18,2) NOT NULL CHECK (labour_cost >= 0),
  overhead_cost           NUMERIC(18,2) NOT NULL CHECK (overhead_cost >= 0),
  conversion_cost         NUMERIC(18,2) NOT NULL,
  batch_cost              NUMERIC(18,2) NOT NULL,
  output_value            NUMERIC(18,2) NOT NULL,
  fg_adjustment           NUMERIC(18,2) NOT NULL,
  variance_value          NUMERIC(18,2) NOT NULL,
  toll_cost               NUMERIC(18,2) NOT NULL,
  conversion_entry_id     BIGINT        REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,
  adjustment_movement_id  BIGINT        REFERENCES inv.stock_movements (id) ON DELETE RESTRICT,
  closing_entry_id        BIGINT        REFERENCES fin.journal_entries (id) ON DELETE RESTRICT,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by              BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by              BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (conversion_cost = machine_cost + labour_cost + overhead_cost),
  CHECK (batch_cost = materials_cost + conversion_cost),
  CHECK ((conversion_cost = 0) = (conversion_entry_id IS NULL)),
  CHECK ((fg_adjustment = 0) = (adjustment_movement_id IS NULL)),
  -- Toll (owner 2026-12-01): the FG lot has no value; the whole batch cost goes to cost of toll manufacturing.
  CHECK (NOT is_toll OR (output_value = 0 AND fg_adjustment = 0 AND variance_value = 0 AND toll_cost = batch_cost
                         AND (toll_cost = 0) = (closing_entry_id IS NULL))),
  -- Own: batch cost − value at output goes onto the lot, or (lot empty) to production variance, never both.
  CHECK (is_toll OR (toll_cost = 0 AND fg_adjustment + variance_value = batch_cost - output_value
                     AND (fg_adjustment = 0 OR variance_value = 0)
                     AND (variance_value = 0) = (closing_entry_id IS NULL)))
);
CREATE INDEX batch_closes_lot_idx ON prod.batch_closes (lot_id);
SELECT core.enable_audit('prod.batch_closes');
SELECT core.enable_touch('prod.batch_closes');
SELECT core.forbid_delete('prod.batch_closes');

CREATE TABLE prod.batch_close_resources (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  close_id            BIGINT        NOT NULL REFERENCES prod.batch_closes (id) ON DELETE RESTRICT,
  batch_stage_id      BIGINT        NOT NULL UNIQUE REFERENCES prod.batch_stages (id) ON DELETE RESTRICT,
  production_line_id  BIGINT        NOT NULL REFERENCES master.production_lines (id) ON DELETE RESTRICT,
  cost_rate_id        BIGINT        NOT NULL REFERENCES fin.cost_rates (id) ON DELETE RESTRICT,
  machine_hours       NUMERIC(18,4) NOT NULL CHECK (machine_hours >= 0),
  labour_hours        NUMERIC(18,4) NOT NULL CHECK (labour_hours >= 0),
  machine_rate        NUMERIC(18,6) NOT NULL,
  labour_rate         NUMERIC(18,6) NOT NULL,
  overhead_pct        NUMERIC(9,4)  NOT NULL,
  machine_cost        NUMERIC(18,2) NOT NULL,
  labour_cost         NUMERIC(18,2) NOT NULL,
  overhead_cost       NUMERIC(18,2) NOT NULL,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (machine_cost = round(machine_hours * machine_rate, 2)),
  CHECK (labour_cost = round(labour_hours * labour_rate, 2)),
  CHECK (overhead_cost = round((machine_cost + labour_cost) * overhead_pct / 100, 2))
);
CREATE INDEX batch_close_resources_close_idx ON prod.batch_close_resources (close_id);
SELECT core.enable_audit('prod.batch_close_resources');
SELECT core.enable_touch('prod.batch_close_resources');
SELECT core.forbid_delete('prod.batch_close_resources');

-- A close is written once, for an IN_PROCESS batch, from its own records; never changed.
CREATE FUNCTION prod.guard_batch_closes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  out RECORD;
  materials NUMERIC;
  booked NUMERIC;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a batch close is final and never changed' USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id, status, batch_no, customer_id INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF o.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the batch is not this company''s' USING ERRCODE = 'P0001';
  END IF;
  IF o.status <> 'IN_PROCESS' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: batch % is %; it is closed while IN_PROCESS', o.batch_no, o.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.close_date <> core.today() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a batch is closed as of today' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.is_toll IS DISTINCT FROM (o.customer_id IS NOT NULL) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a toll batch is one made for a toll customer' USING ERRCODE = 'P0001';
  END IF;
  SELECT lot_id, movement_id INTO out FROM prod.production_outputs WHERE order_id = NEW.order_id AND status = 'VERIFIED';
  IF out.lot_id IS NULL THEN
    RAISE EXCEPTION 'OUTPUT_NOT_VERIFIED: batch % has no verified output', o.batch_no USING ERRCODE = 'P0001';
  END IF;
  IF out.lot_id <> NEW.lot_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the close names the batch''s FG lot' USING ERRCODE = 'P0001';
  END IF;
  -- Materials = own lots issued, net of returns (customer lots carry no value, rule 12).
  SELECT COALESCE(-sum(value), 0) INTO materials FROM inv.stock_movements
   WHERE ref_doc_type = 'PROD_ORDER' AND ref_doc_id = NEW.order_id AND movement_type IN ('ISSUE', 'ISSUE_RETURN');
  IF NEW.materials_cost <> materials THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the materials cost is the value of the batch''s issues net of returns (%)', materials USING ERRCODE = 'P0001';
  END IF;
  SELECT value INTO booked FROM inv.stock_movements WHERE id = out.movement_id;
  IF NEW.output_value <> booked THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the output value is the value booked at output (%)', booked USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_batch_closes BEFORE INSERT OR UPDATE ON prod.batch_closes
  FOR EACH ROW EXECUTE FUNCTION prod.guard_batch_closes();

-- A resource row is a signed stage of the batch, costed at the line's rate in force on the close date.
CREATE FUNCTION prod.guard_batch_close_resources() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  s RECORD;
  rate RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a batch close is final and never changed' USING ERRCODE = 'P0001';
  END IF;
  SELECT order_id, close_date, company_id INTO c FROM prod.batch_closes WHERE id = NEW.close_id;
  SELECT order_id, status, production_line_id, machine_hours, labour_hours INTO s FROM prod.batch_stages WHERE id = NEW.batch_stage_id;
  IF s.order_id IS DISTINCT FROM c.order_id OR s.status <> 'SIGNED' OR c.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a close resource is a signed stage of the closed batch' USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.production_line_id, NEW.machine_hours, NEW.labour_hours) IS DISTINCT FROM (s.production_line_id, s.machine_hours, s.labour_hours) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a close resource copies the stage''s line and hours' USING ERRCODE = 'P0001';
  END IF;
  SELECT id, machine_rate, labour_rate, overhead_pct INTO rate FROM fin.cost_rates
   WHERE production_line_id = s.production_line_id AND effective_from <= c.close_date
   ORDER BY effective_from DESC LIMIT 1;
  IF rate.id IS NULL THEN
    RAISE EXCEPTION 'COST_RATE_MISSING: the stage''s production line has no cost rate in force on %', to_char(c.close_date, 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.cost_rate_id, NEW.machine_rate, NEW.labour_rate, NEW.overhead_pct) IS DISTINCT FROM (rate.id, rate.machine_rate, rate.labour_rate, rate.overhead_pct) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a close resource uses the line''s rate in force on the close date' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_batch_close_resources BEFORE INSERT OR UPDATE ON prod.batch_close_resources
  FOR EACH ROW EXECUTE FUNCTION prod.guard_batch_close_resources();

-- ---------------------------------------------------------------- IN_PROCESS → AWAITING_QA

CREATE FUNCTION prod.guard_order_close() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  out RECORD;
  sums RECORD;
  n_stages INTEGER;
  wip NUMERIC;
BEGIN
  IF NOT (OLD.status = 'IN_PROCESS' AND NEW.status = 'AWAITING_QA') THEN
    RETURN NEW;
  END IF;
  SELECT * INTO c FROM prod.batch_closes WHERE order_id = NEW.id;
  IF c.id IS NULL THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: batch % leaves IN_PROCESS only through its batch close', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.approvals a
                  WHERE a.id = c.approval_id AND a.doc_type = 'BATCH_CLOSE' AND a.doc_table = 'prod.production_orders'
                    AND a.doc_id = NEW.id::text AND a.status = 'APPROVED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the close of batch % needs its approved BATCH_CLOSE request', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  SELECT yield_in_range INTO out FROM prod.production_outputs WHERE order_id = NEW.id AND status = 'VERIFIED';
  IF NOT out.yield_in_range THEN
    RAISE EXCEPTION 'YIELD_OUT_OF_RANGE: batch % yield is outside the formula''s range; a deviation is needed before close', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  PERFORM prod.assert_dispensing_verified(NEW.id);
  IF NOT EXISTS (SELECT 1 FROM inv.lots WHERE id = c.lot_id AND batch_closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the FG lot of batch % is not marked closed', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  SELECT count(*) AS n, COALESCE(sum(machine_cost), 0) AS m, COALESCE(sum(labour_cost), 0) AS l, COALESCE(sum(overhead_cost), 0) AS o
    INTO sums FROM prod.batch_close_resources WHERE close_id = c.id;
  SELECT count(*) INTO n_stages FROM prod.batch_stages WHERE order_id = NEW.id;
  IF sums.n <> n_stages OR (sums.m, sums.l, sums.o) IS DISTINCT FROM (c.machine_cost, c.labour_cost, c.overhead_cost) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the close of batch % costs every stage, and its totals are the stages''', NEW.batch_no USING ERRCODE = 'P0001';
  END IF;
  wip := prod.batch_wip_balance(NEW.id);
  IF wip <> 0 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: batch % still holds % in WIP; the close clears it', NEW.batch_no, wip USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_order_close BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_order_close();
