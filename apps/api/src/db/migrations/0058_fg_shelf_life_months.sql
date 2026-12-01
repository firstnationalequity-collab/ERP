-- 0058 · M6 · FG shelf life in months; FG expiry at month end (owner — confirmed 2026-12-01).
--
--   master.items.shelf_life_months: the shelf life of a finished-goods item, in whole months (1..120). Only FG items
--     carry it; materials keep shelf_life_days. After DRAFT a change needs the QA countersign, like the other GMP
--     fields (0011 / 0028).
--   master.fg_expiry_date(mfg, months): the last day of the month (mfg month + months − 1).
--     Owner example: mfg 12-2026, 24 months → 30-11-2028.
--   prod.production_outputs: the expiry of an output entry is master.fg_expiry_date(mfg date, the FG item's
--     shelf_life_months) (replaces "mfg date + shelf life days", 0057). QA to confirm the label convention.

ALTER TABLE master.items
  ADD COLUMN shelf_life_months INTEGER CHECK (shelf_life_months BETWEEN 1 AND 120),
  ADD CONSTRAINT items_shelf_life_months_fg CHECK (shelf_life_months IS NULL OR type = 'FG');

CREATE FUNCTION master.fg_expiry_date(p_mfg DATE, p_months INTEGER) RETURNS DATE
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT (date_trunc('month', p_mfg) + make_interval(months => p_months) - INTERVAL '1 day')::date
$$;

-- 0028's countersign rule, with shelf_life_months among the GMP fields.
CREATE OR REPLACE FUNCTION master.require_item_countersign() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  gmp_change BOOLEAN;
  qc_change BOOLEAN;
BEGIN
  IF OLD.status = 'DRAFT' THEN
    RETURN NULL;
  END IF;
  gmp_change := master.is_gmp_item_type(NEW.type)
    AND (NEW.shelf_life_days, NEW.shelf_life_months, NEW.retest_days, NEW.storage_zone, NEW.is_controlled)
        IS DISTINCT FROM (OLD.shelf_life_days, OLD.shelf_life_months, OLD.retest_days, OLD.storage_zone, OLD.is_controlled);
  qc_change := NEW.qc_required IS DISTINCT FROM OLD.qc_required;
  IF (gmp_change OR qc_change)
     AND NOT EXISTS (
       SELECT 1 FROM core.e_signatures s
        WHERE s.record_table = 'master.items' AND s.record_id = NEW.id::text
          AND s.meaning = 'APPROVED' AND s.tx_id = txid_current()
          AND s.user_id <> NEW.updated_by
          AND core.user_holds_key(s.user_id, 'master.item.approve')
     ) THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: changing % of this item needs a QA countersign by another person',
      CASE WHEN qc_change THEN 'whether it needs QC' ELSE 'shelf life, retest period, storage zone or controlled flag' END
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;

-- The output entry's expiry follows the month rule from the FG item's shelf life in months.
CREATE FUNCTION prod.guard_output_expiry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  months INTEGER;
BEGIN
  SELECT shelf_life_months INTO months FROM master.items WHERE id = NEW.item_id;
  IF months IS NULL THEN
    RAISE EXCEPTION 'SHELF_LIFE_REQUIRED: the FG item has no shelf life in months; the lot''s expiry cannot be set' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.expiry_date IS DISTINCT FROM master.fg_expiry_date(NEW.mfg_date, months) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the expiry is the last day of the month (mfg month + % months − 1): %',
      months, to_char(master.fg_expiry_date(NEW.mfg_date, months), 'DD-MM-YYYY') USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_output_expiry BEFORE INSERT ON prod.production_outputs
  FOR EACH ROW EXECUTE FUNCTION prod.guard_output_expiry();
