-- 0043 · M5 task 1 · Lot date correction before QC approval (owner confirmed 2026-11-30; CLAUDE.md rule 1).
--
-- A wrong mfg / expiry / retest date entered at receipt is corrected, never extended: only while the lot is QUARANTINE
-- or UNDER_TEST, only by the QC Manager (qc.lot.correct_dates) with their own e-signature APPROVED on the lot, a reason,
-- and the supplier's CoA attached to the lot's current sample request (qc.sample_requests, a GMP attachment target).
-- Once a lot is APPROVED / RELEASED (or any later status, incl. RETEST_DUE, EXPIRED, HOLD, REJECTED) its dates follow
-- the existing rules only: expiry never changes (0042 EXPIRY_LOCKED), the retest date moves with a QC approval (0037).
--
--   qc.lot_date_corrections   insert-only; old → new of each date; the e-signature (subject names the new dates) and
--                             the CoA file; checked on insert, and at commit the lot carries the new dates.
--   inv.lots                  expiry_date and mfg_date change only with a correction of this transaction (mfg_date had
--                             no lock before); retest_date: a QC approval (0037) or a correction.

-- ---------------------------------------------------------------- the CoA lives on the sample request
CREATE OR REPLACE FUNCTION core.gmp_attachment_tables() RETURNS TEXT[]
LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['master.approved_sources', 'qc.coas', 'qc.sample_requests']::TEXT[];
$$;

-- ---------------------------------------------------------------- corrections (insert-only)
CREATE TABLE qc.lot_date_corrections (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  lot_id            BIGINT        NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  lot_status        TEXT          NOT NULL CHECK (lot_status IN ('QUARANTINE', 'UNDER_TEST')),
  sample_request_id BIGINT        NOT NULL REFERENCES qc.sample_requests (id) ON DELETE RESTRICT,
  old_mfg_date      DATE,
  new_mfg_date      DATE,
  old_expiry_date   DATE,
  new_expiry_date   DATE,
  old_retest_date   DATE,
  new_retest_date   DATE,
  reason            TEXT          NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  coa_attachment_id BIGINT        NOT NULL REFERENCES core.attachments (id) ON DELETE RESTRICT,
  esign_id          BIGINT        NOT NULL UNIQUE REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  corrected_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  corrected_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  tx_id             BIGINT        NOT NULL DEFAULT txid_current(),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CONSTRAINT correction_changes_a_date CHECK (
    new_mfg_date IS DISTINCT FROM old_mfg_date OR new_expiry_date IS DISTINCT FROM old_expiry_date
    OR new_retest_date IS DISTINCT FROM old_retest_date),
  CONSTRAINT correction_dates CHECK (
    (new_expiry_date IS NULL OR new_mfg_date IS NULL OR new_expiry_date > new_mfg_date)
    AND (new_retest_date IS NULL OR new_expiry_date IS NULL OR new_retest_date <= new_expiry_date)
    AND (new_retest_date IS NULL OR new_mfg_date IS NULL OR new_retest_date > new_mfg_date))
);
CREATE INDEX lot_date_corrections_lot_idx ON qc.lot_date_corrections (lot_id, id);
SELECT core.enable_audit('qc.lot_date_corrections');
SELECT core.forbid_delete('qc.lot_date_corrections');

-- The e-signature subject: binds the signature to the lot and the new dates (TS: dateCorrectionSubject()).
CREATE FUNCTION qc.date_correction_subject(p_lot BIGINT, p_mfg DATE, p_expiry DATE, p_retest DATE) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT format('CORRECT DATES lot %s mfg %s expiry %s retest %s', p_lot,
                COALESCE(to_char(p_mfg, 'YYYY-MM-DD'), 'none'), COALESCE(to_char(p_expiry, 'YYYY-MM-DD'), 'none'),
                COALESCE(to_char(p_retest, 'YYYY-MM-DD'), 'none'));
$$;

CREATE FUNCTION qc.guard_lot_date_correction() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lot RECORD;
  req RECORD;
  sig RECORD;
  att RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: a lot date correction is never changed' USING ERRCODE = 'P0001';
  END IF;
  SELECT l.company_id, l.lot_no, l.status, l.mfg_date, l.expiry_date, l.retest_date, i.type INTO lot
    FROM inv.lots l JOIN master.items i ON i.id = l.item_id WHERE l.id = NEW.lot_id FOR UPDATE OF l;
  IF lot.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the lot is not in this company' USING ERRCODE = 'P0001';
  END IF;
  IF lot.type = 'FG' THEN
    RAISE EXCEPTION 'FG_LOT_QA_DECIDES: finished-goods lot % takes its dates from the batch record; QC does not correct them', lot.lot_no
      USING ERRCODE = 'P0001';
  END IF;
  IF lot.status NOT IN ('QUARANTINE', 'UNDER_TEST') THEN
    RAISE EXCEPTION 'EXPIRY_LOCKED: lot % is %; its dates are corrected only before QC approval (QUARANTINE / UNDER_TEST)', lot.lot_no, lot.status
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.lot_status IS DISTINCT FROM lot.status
     OR NEW.old_mfg_date IS DISTINCT FROM lot.mfg_date OR NEW.old_expiry_date IS DISTINCT FROM lot.expiry_date
     OR NEW.old_retest_date IS DISTINCT FROM lot.retest_date THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the correction records lot %''s current status and dates as the old values', lot.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF lot.type = 'API' AND (NEW.new_mfg_date IS NULL OR NEW.new_expiry_date IS NULL OR NEW.new_retest_date IS NULL) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an API lot keeps its mfg, expiry and retest dates' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.new_mfg_date > core.company_today() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a manufacturing date is not in the future' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.corrected_by IS DISTINCT FROM core.current_user_id() OR NOT core.user_holds_key(NEW.corrected_by, 'qc.lot.correct_dates') THEN
    RAISE EXCEPTION 'FORBIDDEN: lot dates are corrected by the signed-in holder of qc.lot.correct_dates' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.tx_id IS DISTINCT FROM txid_current() OR NEW.corrected_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a correction is stamped when it is made' USING ERRCODE = 'P0001';
  END IF;
  SELECT user_id, meaning, reason, subject, record_table, record_id, tx_id INTO sig FROM core.e_signatures WHERE id = NEW.esign_id;
  IF sig.user_id IS DISTINCT FROM NEW.corrected_by OR sig.meaning IS DISTINCT FROM 'APPROVED'
     OR sig.reason IS DISTINCT FROM NEW.reason OR sig.record_table IS DISTINCT FROM 'inv.lots'
     OR sig.record_id IS DISTINCT FROM NEW.lot_id::text OR sig.tx_id IS DISTINCT FROM txid_current()
     OR sig.subject IS DISTINCT FROM qc.date_correction_subject(NEW.lot_id, NEW.new_mfg_date, NEW.new_expiry_date, NEW.new_retest_date) THEN
    RAISE EXCEPTION 'ESIGN_FAILED: a date correction needs the QC Manager''s own APPROVED e-signature on the lot naming the new dates, recorded now'
      USING ERRCODE = 'P0001';
  END IF;
  SELECT lot_id, status INTO req FROM qc.sample_requests WHERE id = NEW.sample_request_id;
  IF req.lot_id IS DISTINCT FROM NEW.lot_id OR req.status NOT IN ('OPEN', 'SAMPLED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the correction cites the lot''s current (OPEN / SAMPLED) sample request' USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id, record_table, record_id, voided_at INTO att FROM core.attachments WHERE id = NEW.coa_attachment_id;
  IF att.company_id IS DISTINCT FROM NEW.company_id OR att.record_table IS DISTINCT FROM 'qc.sample_requests'
     OR att.record_id IS DISTINCT FROM NEW.sample_request_id::text OR att.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'COA_REQUIRED: attach the supplier''s CoA to the lot''s sample request (not voided) before correcting its dates'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_lot_date_correction BEFORE INSERT OR UPDATE ON qc.lot_date_corrections
  FOR EACH ROW EXECUTE FUNCTION qc.guard_lot_date_correction();

-- At commit: the lot carries the corrected dates.
CREATE FUNCTION qc.check_lot_date_correction_applied() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lot RECORD;
BEGIN
  SELECT lot_no, mfg_date, expiry_date, retest_date INTO lot FROM inv.lots WHERE id = NEW.lot_id;
  IF lot.mfg_date IS DISTINCT FROM NEW.new_mfg_date OR lot.expiry_date IS DISTINCT FROM NEW.new_expiry_date
     OR lot.retest_date IS DISTINCT FROM NEW.new_retest_date THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: lot % takes the corrected dates in the same transaction', lot.lot_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_lot_date_correction_applied AFTER INSERT ON qc.lot_date_corrections
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qc.check_lot_date_correction_applied();

-- ---------------------------------------------------------------- lots: mfg / expiry change only with a correction
-- Replaces 0042's function (expiry never changed) with: expiry and mfg date change only with a correction of this
-- transaction carrying exactly the new values, while the lot is QUARANTINE / UNDER_TEST.
CREATE OR REPLACE FUNCTION inv.guard_lot_expiry_fixed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  corrected BOOLEAN;
BEGIN
  IF NEW.expiry_date IS NOT DISTINCT FROM OLD.expiry_date AND NEW.mfg_date IS NOT DISTINCT FROM OLD.mfg_date THEN
    RETURN NEW;
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM qc.lot_date_corrections c
     WHERE c.lot_id = NEW.id AND c.tx_id = txid_current() AND OLD.status IN ('QUARANTINE', 'UNDER_TEST')
       AND c.new_mfg_date IS NOT DISTINCT FROM NEW.mfg_date AND c.new_expiry_date IS NOT DISTINCT FROM NEW.expiry_date
  ) INTO corrected;
  IF NOT corrected THEN
    IF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date THEN
      RAISE EXCEPTION 'EXPIRY_LOCKED: lot %''s expiry date is never changed or extended; before QC approval only a QC Manager correction fixes a wrong entry', NEW.lot_no
        USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'RECORD_LOCKED: lot %''s manufacturing date changes only with a QC Manager correction before QC approval', NEW.lot_no
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER guard_lot_expiry_fixed ON inv.lots;
CREATE TRIGGER guard_lot_expiry_fixed BEFORE UPDATE OF expiry_date, mfg_date ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION inv.guard_lot_expiry_fixed();

-- ---------------------------------------------------------------- lots: retest date also with a correction
-- 0038's function (unchanged status part), with one more way for retest_date to change: a date correction of this
-- transaction (assay and water still only with a QC approval).
CREATE OR REPLACE FUNCTION inv.guard_lot_qc_disposition() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  is_fg BOOLEAN;
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT i.type = 'FG' INTO is_fg FROM master.items i WHERE i.id = NEW.item_id;
    -- Material lots only for UNDER_TEST / HOLD: the FG lot moves are guarded with QA release (M6 / M7; owner 2026-11-27).
    IF (OLD.status = 'UNDER_TEST' AND NEW.status IN ('APPROVED', 'REJECTED') AND NOT is_fg)
       OR (OLD.status = 'HOLD' AND NEW.status = 'REJECTED' AND NOT is_fg)
       OR (OLD.status = 'QUARANTINE' AND NEW.status = 'REJECTED') THEN
      IF NOT EXISTS (SELECT 1 FROM qc.dispositions d WHERE d.lot_id = NEW.id AND d.tx_id = txid_current()
                        AND d.from_status = OLD.status AND d.decision = NEW.status) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: lot % moves % → % only with a QC Manager disposition', NEW.lot_no, OLD.status, NEW.status
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  IF NEW.assay_pct IS DISTINCT FROM OLD.assay_pct OR NEW.water_pct IS DISTINCT FROM OLD.water_pct
     OR (NEW.retest_date IS DISTINCT FROM OLD.retest_date
         AND NOT EXISTS (SELECT 1 FROM qc.lot_date_corrections c
                          WHERE c.lot_id = NEW.id AND c.tx_id = txid_current() AND OLD.status IN ('QUARANTINE', 'UNDER_TEST')
                            AND c.new_retest_date IS NOT DISTINCT FROM NEW.retest_date)) THEN
    IF NOT EXISTS (
       SELECT 1 FROM qc.dispositions d
        WHERE d.lot_id = NEW.id AND d.tx_id = txid_current() AND d.decision = 'APPROVED'
          AND (NEW.assay_pct IS NOT DISTINCT FROM OLD.assay_pct OR NEW.assay_pct = d.assay_pct)
          AND (NEW.water_pct IS NOT DISTINCT FROM OLD.water_pct OR NEW.water_pct = d.water_pct)
          AND (NEW.retest_date IS NOT DISTINCT FROM OLD.retest_date OR NEW.retest_date = d.retest_date)
    ) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: lot %''s assay, water and retest date change only with a QC approval (retest date: or a correction before approval)', NEW.lot_no
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
