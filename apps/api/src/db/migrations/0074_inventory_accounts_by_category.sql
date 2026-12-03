-- 0074 (core enhancement 1, owner 03-12-2026): inventory control accounts per item category.
--
-- Finance maps every item category (RM, PM, API / excipient, consumables, FG, ...) to one inventory control account.
-- Every stock journal takes the INVENTORY account from this map (engines/posting); posting rules no longer supply the
-- INVENTORY role. The map is append-only: each row is the category's account from then on. Changing a category's
-- account ("remap") needs a Finance Manager e-signature and a reason and, when the category holds own-stock value,
-- posts an INVENTORY_RECLASS journal in the same transaction (Dr new account / Cr old account for the category's
-- ledger value), so posted history is never changed and the GL keeps equal to the ledger per account.
--
-- Existing data: every existing category is mapped to the account its stock was posted to until now (its own
-- active INVENTORY rule, else the default rule), so nothing moves; Finance then remaps (with reclass journals).

-- ---------------------------------------------------------------- journal lines carry the item category (INVENTORY)
-- New INVENTORY lines name their item category (NULL on every line posted before 0074 and on other roles). A stock
-- reversal after a remap moves the mirrored amount back onto the category's current account (engines/posting).
ALTER TABLE fin.journal_lines ADD COLUMN item_category_id BIGINT REFERENCES master.item_categories (id) ON DELETE RESTRICT;
CREATE INDEX journal_lines_item_category_idx ON fin.journal_lines (item_category_id) WHERE item_category_id IS NOT NULL;

-- ---------------------------------------------------------------- the map
CREATE TABLE fin.inventory_account_map (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  item_category_id    BIGINT        NOT NULL REFERENCES master.item_categories (id) ON DELETE RESTRICT,
  account_id          BIGINT        NOT NULL REFERENCES fin.accounts (id) ON DELETE RESTRICT,
  previous_account_id BIGINT        REFERENCES fin.accounts (id) ON DELETE RESTRICT,  -- NULL = first mapping
  -- A remap applies to stock postings dated on or after this day (the reclass journal's date); NULL = always.
  effective_date      DATE,
  stock_value         NUMERIC(18,2) NOT NULL DEFAULT 0,  -- own-stock ledger value moved by the reclass journal
  reason              TEXT,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by          BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK (previous_account_id IS NULL OR previous_account_id <> account_id),
  CHECK (previous_account_id IS NULL OR (effective_date IS NOT NULL AND length(trim(coalesce(reason, ''))) >= 3)),
  CHECK (previous_account_id IS NOT NULL OR stock_value = 0)
);
CREATE INDEX inventory_account_map_category_idx ON fin.inventory_account_map (company_id, item_category_id, id DESC);
CREATE INDEX inventory_account_map_account_idx ON fin.inventory_account_map (account_id);
SELECT core.enable_audit('fin.inventory_account_map');
SELECT core.make_append_only('fin.inventory_account_map');

-- The category's account now (latest row), or NULL when the category is not mapped.
CREATE FUNCTION fin.inventory_account_of(c BIGINT, category BIGINT) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT m.account_id FROM fin.inventory_account_map m
   WHERE m.company_id = c AND m.item_category_id = category ORDER BY m.id DESC LIMIT 1
$$;

-- The category's account on a date: the latest row in force that day (a remap is in force from its effective date,
-- the day its reclassification journal moved the value), for the reconciliation as of a date.
CREATE FUNCTION fin.inventory_account_on(c BIGINT, category BIGINT, d DATE) RETURNS BIGINT
LANGUAGE sql STABLE AS $$
  SELECT m.account_id FROM fin.inventory_account_map m
   WHERE m.company_id = c AND m.item_category_id = category AND (m.effective_date IS NULL OR m.effective_date <= d)
   ORDER BY m.id DESC LIMIT 1
$$;

-- An inventory control account: mapped to a category at any time, or named by an INVENTORY posting rule (before 0074).
CREATE FUNCTION fin.is_inventory_account(c BIGINT, account BIGINT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT FROM fin.inventory_account_map m WHERE m.company_id = c AND m.account_id = account)
      OR EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id = c AND r.account_id = account AND r.account_role = 'INVENTORY')
$$;

CREATE FUNCTION fin.guard_inventory_account_map() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  acct RECORD;
  cat RECORD;
  current_account BIGINT;
BEGIN
  SELECT company_id, code, type, is_postable, is_active INTO acct FROM fin.accounts WHERE id = NEW.account_id;
  IF acct.company_id <> NEW.company_id OR acct.type <> 'ASSET' OR NOT acct.is_postable OR NOT acct.is_active THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an inventory account is an active postable ASSET account (%)', acct.code USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id INTO cat FROM master.item_categories WHERE id = NEW.item_category_id;
  IF cat.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the item category belongs to another company' USING ERRCODE = 'P0001';
  END IF;
  -- One change at a time per category (engines/posting takes the shared lock for every stock journal).
  PERFORM pg_advisory_xact_lock(74, NEW.item_category_id::int);
  current_account := fin.inventory_account_of(NEW.company_id, NEW.item_category_id);
  IF current_account IS DISTINCT FROM NEW.previous_account_id THEN
    RAISE EXCEPTION 'INVENTORY_ACCOUNT_CHANGED: the category''s current account is not the one this change replaces' USING ERRCODE = 'P0001';
  END IF;
  -- Inventory accounts are control accounts: no manual journal posts to them (0064).
  UPDATE fin.accounts SET is_control = true WHERE id = NEW.account_id AND NOT is_control;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_inventory_account_map BEFORE INSERT ON fin.inventory_account_map
  FOR EACH ROW EXECUTE FUNCTION fin.guard_inventory_account_map();

-- At commit, a remap carries its e-signature and the category's whole own-stock value, moved by a posted
-- INVENTORY_RECLASS journal of exactly that amount from the old account to the new one.
CREATE FUNCTION fin.require_inventory_reclass() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  ledger NUMERIC;
  moved_in NUMERIC;
  moved_out NUMERIC;
BEGIN
  IF NEW.previous_account_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT FROM core.e_signatures s WHERE s.record_table = 'fin.inventory_account_map' AND s.record_id = NEW.id::text) THEN
    RAISE EXCEPTION 'ESIGN_REQUIRED: changing a category''s inventory account needs an e-signature' USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(sum(m.value), 0) INTO ledger
    FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id JOIN master.items i ON i.id = l.item_id
   WHERE m.company_id = NEW.company_id AND l.owner_type = 'OWN' AND i.category_id = NEW.item_category_id;
  IF ledger <> NEW.stock_value THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the remap moves %, the category holds % of own stock', NEW.stock_value, ledger USING ERRCODE = 'P0001';
  END IF;
  SELECT coalesce(sum(l.debit - l.credit) FILTER (WHERE l.account_id = NEW.account_id), 0),
         coalesce(sum(l.credit - l.debit) FILTER (WHERE l.account_id = NEW.previous_account_id), 0)
    INTO moved_in, moved_out
    FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id = e.id
   WHERE e.company_id = NEW.company_id AND e.source_type = 'INVENTORY_ACCOUNT_MAP' AND e.source_id = NEW.id
     AND e.event = 'INVENTORY_RECLASS' AND e.status = 'POSTED' AND e.reversal_of IS NULL;
  IF moved_in <> NEW.stock_value OR moved_out <> NEW.stock_value THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the reclassification journal must move % from the old to the new account', NEW.stock_value
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER require_inventory_reclass AFTER INSERT ON fin.inventory_account_map
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin.require_inventory_reclass();

-- ---------------------------------------------------------------- INVENTORY_RECLASS event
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
    WHEN 'INVENTORY_RECLASS'    THEN ARRAY['INVENTORY']
    ELSE ARRAY[]::TEXT[]
  END)
$$;

ALTER TABLE fin.journal_entries DROP CONSTRAINT journal_entries_event_check;
ALTER TABLE fin.journal_entries ADD CONSTRAINT journal_entries_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE', 'MATERIAL_ISSUE',
  'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH', 'SALES_RETURN_RECEIPT',
  'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST', 'INVENTORY_RECLASS'));
-- The rule check lists every event (shared enum = CHECK). The seeded INVENTORY_RECLASS/INVENTORY rule is never read:
-- since 0074 every INVENTORY line takes its category's mapped account, and the engine posts a reclass only with the
-- map's two accounts.
ALTER TABLE fin.posting_rules DROP CONSTRAINT posting_rules_event_check;
ALTER TABLE fin.posting_rules ADD CONSTRAINT posting_rules_event_check CHECK (event IN (
  'GRN_RECEIPT', 'LANDED_COST', 'IMPORT_TAX', 'VENDOR_INVOICE', 'VENDOR_PAYMENT', 'VENDOR_DEBIT_NOTE', 'MATERIAL_ISSUE',
  'MATERIAL_RETURN', 'CONVERSION_ABSORB', 'FG_OUTPUT', 'FG_COST_ADJUSTMENT', 'DISPATCH', 'SALES_RETURN_RECEIPT',
  'SALES_INVOICE', 'TOLL_INVOICE', 'CREDIT_NOTE', 'CUSTOMER_RECEIPT', 'STOCK_ADJUSTMENT', 'LOT_DESTROYED', 'LOT_RETURNED',
  'ROUNDING_DIFFERENCE', 'QC_SAMPLE', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST', 'INVENTORY_RECLASS'));

-- ---------------------------------------------------------------- reports read inventory accounts through the function
CREATE OR REPLACE FUNCTION core.dashboard_inventory(c BIGINT,d DATE,with_cost BOOLEAN) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ledger AS MATERIALIZED (
    SELECT m.lot_id,sum(m.qty) AS qty,sum(m.value) AS value
    FROM inv.stock_movements m WHERE m.company_id=c AND m.movement_date<=d GROUP BY m.lot_id
  ), classes AS (
    SELECT i.type,sum(ledger.value) AS value FROM ledger JOIN inv.lots l ON l.id=ledger.lot_id
      JOIN master.items i ON i.id=l.item_id GROUP BY i.type
  ), soon AS MATERIALIZED (
    SELECT l.id,l.lot_no,l.expiry_date,i.name,i.type,u.code AS unit,ledger.qty,ledger.value
    FROM inv.lots l JOIN ledger ON ledger.lot_id=l.id JOIN master.items i ON i.id=l.item_id
      JOIN master.uoms u ON u.id=i.base_uom_id
    WHERE l.company_id=c AND l.expiry_date BETWEEN d AND d+90 AND ledger.qty>0
  ), gl AS (
    SELECT coalesce(sum(l.debit-l.credit),0) AS value FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
    WHERE with_cost AND j.company_id=c AND j.entry_date<=d AND j.status IN ('POSTED','REVERSED')
      AND fin.is_inventory_account(c, l.account_id)
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'categories',CASE WHEN with_cost THEN coalesce((SELECT jsonb_object_agg(type,value::text) FROM classes),'{}'::jsonb) END,
    'total',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM ledger) END,
    'gl',CASE WHEN with_cost THEN (SELECT value::numeric(38,2)::text FROM gl) END,
    'expiringCount',(SELECT count(*) FROM soon),
    'expiringValue',CASE WHEN with_cost THEN (SELECT coalesce(sum(value),0)::numeric(38,2)::text FROM soon) END,
    'retestCount',(SELECT count(*) FROM inv.lots l WHERE l.company_id=c AND l.status='RETEST_DUE')));
$$;

-- ---------------------------------------------------------------- existing categories keep their account
DO $$
DECLARE
  r RECORD;
BEGIN
  PERFORM set_config('app.user_id', '1', true);
  FOR r IN
    SELECT c.company_id, c.id AS category_id, coalesce(
      (SELECT p.account_id FROM fin.posting_rules p WHERE p.company_id = c.company_id AND p.account_role = 'INVENTORY'
          AND p.item_category_id = c.id AND p.is_active ORDER BY p.id LIMIT 1),
      (SELECT p.account_id FROM fin.posting_rules p WHERE p.company_id = c.company_id AND p.account_role = 'INVENTORY'
          AND p.item_category_id IS NULL AND p.is_active ORDER BY p.id LIMIT 1)) AS account_id
    FROM master.item_categories c ORDER BY c.id
  LOOP
    CONTINUE WHEN r.account_id IS NULL;
    PERFORM set_config('app.company_id', r.company_id::text, true);
    PERFORM set_config('app.reason', '0074: existing category keeps the inventory account it was posted to', true);
    INSERT INTO fin.inventory_account_map (company_id, item_category_id, account_id) VALUES (r.company_id, r.category_id, r.account_id);
  END LOOP;
END;
$$;
