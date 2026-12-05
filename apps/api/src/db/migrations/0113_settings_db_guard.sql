-- 0113_settings_db_guard: review of PR #11 (Admin → Settings). The service validates every setting by its Zod schema,
-- group permission, reason and QA countersign; the database now refuses the same things, so a direct write cannot
-- bypass them. core.setting_rules() mirrors registerSetting() in code (tested equal: __tests__/settings-db.test.ts).

CREATE FUNCTION core.setting_rules() RETURNS TABLE (
  key TEXT, kind TEXT, min_value NUMERIC, max_value NUMERIC, whole BOOLEAN, max_len INTEGER, pattern TEXT,
  permission TEXT, gmp BOOLEAN
) LANGUAGE sql IMMUTABLE AS $$
  SELECT * FROM (VALUES
    -- SYSTEM (core.settings.manage)
    ('company.name',                      'TEXT_REQUIRED', NULL::numeric, NULL::numeric, false, 200, NULL::text, 'core.settings.manage', true),
    ('company.address',                   'TEXT_REQUIRED', NULL, NULL, false, 500, NULL, 'core.settings.manage', true),
    ('company.drap_licence_no',           'TEXT_REQUIRED', NULL, NULL, false, 100, NULL, 'core.settings.manage', true),
    ('company.logo',                      'TEXT_PATTERN',  NULL, NULL, false, NULL, '^(\d+)?$', 'core.settings.manage', false),
    ('inv.abc.a_pct',                     'NUMBER', 1, 99, false, NULL, NULL, 'core.settings.manage', false),
    ('inv.abc.b_pct',                     'NUMBER', 2, 100, false, NULL, NULL, 'core.settings.manage', false),
    ('inv.alert.slow_moving_days',        'NUMBER', 1, 730, true, NULL, NULL, 'core.settings.manage', false),
    ('purch.po.allow_without_pr',         'BOOLEAN', NULL, NULL, false, NULL, NULL, 'core.settings.manage', false),
    ('purch.igp.overdue_hours',           'NUMBER', 1, 720, true, NULL, NULL, 'core.settings.manage', false),
    -- FINANCE (fin.settings.manage)
    ('company.ntn',                       'TEXT', NULL, NULL, false, 40, NULL, 'fin.settings.manage', false),
    ('company.strn',                      'TEXT', NULL, NULL, false, 40, NULL, 'fin.settings.manage', false),
    ('fin.credit_note_threshold',         'TEXT_PATTERN', NULL, NULL, false, NULL, '^(0|[1-9]\d{0,15})(\.\d{1,2})?$', 'fin.settings.manage', false),
    ('fin.toll_material_margin_pct',      'TEXT_PATTERN', NULL, NULL, false, NULL, '^(?:0|[1-9]\d{0,4})(\.\d{1,4})?$', 'fin.settings.manage', false),
    ('fin.rate.max_age_days',             'NUMBER', 0, 31, true, NULL, NULL, 'fin.settings.manage', false),
    ('fin.opening_date',                  'DATE_OR_BLANK', NULL, NULL, false, NULL, NULL, 'fin.settings.manage', false),
    ('purch.rfq.min_value',               'AMOUNT_OR_NULL', NULL, NULL, false, NULL, NULL, 'fin.settings.manage', false),
    ('purch.invoice.price_tolerance_pct', 'NUMBER', 0, 20, false, NULL, NULL, 'fin.settings.manage', false),
    ('purch.invoice.qty_tolerance_pct',   'NUMBER', 0, 10, false, NULL, NULL, 'fin.settings.manage', false),
    ('purch.vendor.filer_check_max_days', 'NUMBER', 1, 365, true, NULL, NULL, 'fin.settings.manage', false),
    -- QUALITY (qa.settings.manage)
    ('inv.alert.near_expiry_days',        'NUMBER', 1, 730, true, NULL, NULL, 'qa.settings.manage', false),
    ('purch.allow_bulk_fg_purchase',      'BOOLEAN', NULL, NULL, false, NULL, NULL, 'qa.settings.manage', true),
    ('purch.grn.over_receipt_pct',        'NUMBER', 0, 10, false, NULL, NULL, 'qa.settings.manage', true),
    ('purch.grn.min_shelf_life_pct',      'NUMBER', 0, 100, false, NULL, NULL, 'qa.settings.manage', true),
    -- PRODUCTION (prod.settings.manage)
    ('prod.extra_issue.deviation_pct',    'NUMBER', 0, 100, false, NULL, NULL, 'prod.settings.manage', true),
    ('prod.packaging.tolerance_pct',      'NUMBER', 0, 100, false, NULL, NULL, 'prod.settings.manage', true),
    ('prod.mrp.lead_days',                'NUMBER', 0, 365, true, NULL, NULL, 'prod.settings.manage', false)
  ) AS r(key, kind, min_value, max_value, whole, max_len, pattern, permission, gmp)
$$;

CREATE FUNCTION core.guard_setting_value() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rule RECORD;
  t TEXT := jsonb_typeof(NEW.value);
  s TEXT := NEW.value #>> '{}';
  n NUMERIC;
  ok BOOLEAN := false;
BEGIN
  SELECT * INTO rule FROM core.setting_rules() r WHERE r.key = NEW.key;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: % is not a declared setting', NEW.key USING ERRCODE = 'P0001';
  END IF;
  IF coalesce(btrim(current_setting('app.reason', true)), '') = '' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a setting is changed with a reason' USING ERRCODE = 'P0001';
  END IF;
  IF NOT core.user_holds_key(core.current_user_id(), rule.permission) THEN
    RAISE EXCEPTION 'FORBIDDEN: setting % is changed by a holder of %', NEW.key, rule.permission USING ERRCODE = 'P0001';
  END IF;
  IF rule.kind = 'NUMBER' THEN
    IF t = 'number' THEN
      n := NEW.value::numeric;
      ok := n BETWEEN rule.min_value AND rule.max_value AND (NOT rule.whole OR n = trunc(n));
    END IF;
  ELSIF rule.kind = 'BOOLEAN' THEN
    ok := t = 'boolean';
  ELSIF rule.kind = 'TEXT' THEN
    ok := t = 'string' AND length(s) <= rule.max_len AND s = btrim(s);
  ELSIF rule.kind = 'TEXT_REQUIRED' THEN
    ok := t = 'string' AND length(s) BETWEEN 1 AND rule.max_len AND s = btrim(s);
  ELSIF rule.kind = 'TEXT_PATTERN' THEN
    ok := t IN ('string', 'number') AND s ~ rule.pattern;
  ELSIF rule.kind = 'DATE_OR_BLANK' THEN
    BEGIN
      ok := t = 'string' AND (s = '' OR (s ~ '^\d{4}-\d{2}-\d{2}$' AND to_char(to_date(s, 'YYYY-MM-DD'), 'YYYY-MM-DD') = s));
    EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
      ok := false;
    END;
  ELSIF rule.kind = 'AMOUNT_OR_NULL' THEN
    ok := t = 'null' OR (t = 'object' AND (SELECT array_agg(o.k) FROM jsonb_object_keys(NEW.value) AS o(k)) = ARRAY['amount']
      AND jsonb_typeof(NEW.value -> 'amount') = 'string' AND NEW.value ->> 'amount' ~ '^\d{1,16}(\.\d{1,2})?$');
  END IF;
  IF NOT coalesce(ok, false) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: invalid value for setting %', NEW.key USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_setting_value BEFORE INSERT OR UPDATE ON core.settings
  FOR EACH ROW EXECUTE FUNCTION core.guard_setting_value();

-- A GMP-related setting is countersigned (APPROVED) in the same transaction by another person holding
-- qa.settings.countersign; checked at COMMIT because the signature names the row the change wrote.
CREATE FUNCTION core.check_setting_countersign() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT r.gmp FROM core.setting_rules() r WHERE r.key = NEW.key) AND NOT EXISTS (
    SELECT 1 FROM core.e_signatures e
     WHERE e.record_table = 'core.settings' AND e.record_id = NEW.id::text AND e.company_id = NEW.company_id
       AND e.tx_id = txid_current() AND e.meaning = 'APPROVED' AND e.user_id <> NEW.updated_by
       AND core.user_holds_key(e.user_id, 'qa.settings.countersign')) THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: setting % needs a QA Manager countersign', NEW.key USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_setting_countersign AFTER INSERT OR UPDATE ON core.settings
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION core.check_setting_countersign();
