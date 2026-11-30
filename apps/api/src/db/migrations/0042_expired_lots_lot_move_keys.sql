-- 0042 (M4; owner decision 2026-11-30, a rule change: CLAUDE.md rule 1, architecture §4 lot table).
--
-- 1. EXPIRED → REJECTED before disposal; expiry is never extended.
--      Material lots: the QC Manager (qc.lot.change_status) rejects an EXPIRED lot with their e-signature, reason
--        category EXPIRED (a qc.dispositions row from EXPIRED, no sample request).
--      FG and return lots: the QA Manager (qa.lot.reject_fg) rejects it with their e-signature, reason category
--        EXPIRED (new insert-only qa.lot_rejections; M7 widens it to HOLD → REJECTED).
--      Then the normal witnessed DESTROY / RETURN_TO_VENDOR (0020). EXPIRED has no other move (never back to
--      APPROVED). A lot's expiry date never changes after the lot is created; only the retest date moves, with a
--      passing re-test and a QC approval (0037).
--      Category EXPIRED is accepted only when the lot's expiry date is reached; a description is optional with it.
--
-- 2. Every lot move by key in the database (the gap noted 27-11: → HOLD, HOLD → APPROVED were checked only by the
--    status_history row, not by key). inv.lot_moves() lists every allowed UPDATE move of a lot with its scope
--    (MATERIAL = not FG and not a customer return, FG, RETURN = customer-return lot, ANY), the permission key the actor
--    must hold (SYSTEM = the nightly job's user), the e-signature meaning the history row must carry, and whether a
--    reason is required. inv.guard_lot_move_key() refuses any lot status change whose core.status_history row (written
--    first by core/transition in this transaction) does not match a listed move. The TypeScript maps are tested
--    against this list (lot-move-keys.test.ts).

-- ---------------------------------------------------------------- the allowed lot moves
CREATE FUNCTION inv.lot_moves()
RETURNS TABLE (from_status TEXT, to_status TEXT, scope TEXT, permission_key TEXT, esign_meaning TEXT, reason_required BOOLEAN)
LANGUAGE sql IMMUTABLE AS $$
  VALUES
    -- QC sampling and results (0035, 0036)
    ('QUARANTINE', 'UNDER_TEST', 'ANY',      'qc.result.enter',      NULL,        true),
    ('RETEST_DUE', 'UNDER_TEST', 'ANY',      'qc.result.enter',      NULL,        true),
    ('UNDER_TEST', 'HOLD',       'FG',       'qc.result.enter',      NULL,        true),
    -- QC disposition of material lots (0037, 0038, this migration)
    ('UNDER_TEST', 'APPROVED',   'MATERIAL', 'qc.lot.change_status', 'APPROVED',  true),
    ('UNDER_TEST', 'REJECTED',   'MATERIAL', 'qc.lot.change_status', 'REJECTED',  true),
    ('QUARANTINE', 'REJECTED',   'MATERIAL', 'qc.lot.change_status', 'REJECTED',  true),
    ('HOLD',       'REJECTED',   'MATERIAL', 'qc.lot.change_status', 'REJECTED',  true),
    ('EXPIRED',    'REJECTED',   'MATERIAL', 'qc.lot.change_status', 'REJECTED',  true),
    -- QA: hold and lift (lift = e-signature), FG / return rejection and release (architecture §4)
    ('APPROVED',   'HOLD',       'ANY',      'qa.lot.hold',          NULL,        true),
    ('HOLD',       'APPROVED',   'MATERIAL', 'qa.lot.hold',          'APPROVED',  true),
    ('HOLD',       'REJECTED',   'FG',       'qa.lot.reject_fg',     'REJECTED',  true),
    ('HOLD',       'REJECTED',   'RETURN',   'qa.lot.reject_fg',     'REJECTED',  true),
    ('EXPIRED',    'REJECTED',   'FG',       'qa.lot.reject_fg',     'REJECTED',  true),
    ('EXPIRED',    'REJECTED',   'RETURN',   'qa.lot.reject_fg',     'REJECTED',  true),
    ('HOLD',       'RELEASED',   'RETURN',   'qa.batch.release',     'RELEASED',  true),
    ('UNDER_TEST', 'RELEASED',   'FG',       'qa.batch.release',     'RELEASED',  false),
    ('UNDER_TEST', 'REJECTED',   'FG',       'qa.batch.release',     'REJECTED',  true),
    -- Nightly job (0041)
    ('APPROVED',   'RETEST_DUE', 'ANY',      'SYSTEM',               NULL,        true),
    ('APPROVED',   'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    ('RETEST_DUE', 'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    ('RELEASED',   'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    -- Disposal with the QA witness (0020 checks the witness)
    ('REJECTED',   'DESTROYED',  'ANY',      'inv.lot.dispose',      NULL,        false),
    ('REJECTED',   'RETURNED',   'ANY',      'inv.lot.dispose',      NULL,        false)
$$;

/** MATERIAL, FG or RETURN (a customer-return lot). */
CREATE FUNCTION inv.lot_scope(p_lot BIGINT) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN l.source = 'SALES_RETURN' THEN 'RETURN' WHEN i.type = 'FG' THEN 'FG' ELSE 'MATERIAL' END
    FROM inv.lots l JOIN master.items i ON i.id = l.item_id WHERE l.id = p_lot
$$;

CREATE FUNCTION inv.guard_lot_move_key() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  h RECORD;
  mv RECORD;
  sig RECORD;
  lot_scope TEXT;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  lot_scope := inv.lot_scope(NEW.id);
  SELECT * INTO mv FROM inv.lot_moves() m
   WHERE m.from_status = OLD.status AND m.to_status = NEW.status AND m.scope IN (lot_scope, 'ANY');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a % lot cannot move % → % (lot %)', lower(lot_scope), OLD.status, NEW.status, NEW.lot_no
      USING ERRCODE = 'P0001';
  END IF;
  SELECT x.actor_id, x.esign_id, x.reason INTO h FROM core.status_history x
   WHERE x.entity_table = 'inv.lots' AND x.entity_id = NEW.id::text AND x.from_status = OLD.status
     AND x.to_status = NEW.status AND x.tx_id = txid_current()
   ORDER BY x.id DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: status of inv.lots % must change through core/transition', NEW.id USING ERRCODE = 'P0001';
  END IF;
  IF mv.permission_key = 'SYSTEM' THEN
    IF h.actor_id IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'FORBIDDEN: lot % moves % → % only by the nightly job (SYSTEM)', NEW.lot_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
    END IF;
  ELSIF h.actor_id = 1 OR NOT core.user_holds_key(h.actor_id, mv.permission_key) THEN
    RAISE EXCEPTION 'FORBIDDEN: lot % moves % → % only by a holder of %', NEW.lot_no, OLD.status, NEW.status, mv.permission_key USING ERRCODE = 'P0001';
  END IF;
  IF mv.reason_required AND length(trim(COALESCE(h.reason, ''))) < 3 THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % moves % → % with a reason', NEW.lot_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF mv.esign_meaning IS NOT NULL THEN
    SELECT user_id, meaning, record_table, record_id, tx_id INTO sig FROM core.e_signatures WHERE id = h.esign_id;
    IF h.esign_id IS NULL OR sig.user_id IS DISTINCT FROM h.actor_id OR sig.meaning IS DISTINCT FROM mv.esign_meaning
       OR sig.record_table IS DISTINCT FROM 'inv.lots' OR sig.record_id IS DISTINCT FROM NEW.id::text OR sig.tx_id IS DISTINCT FROM txid_current() THEN
      RAISE EXCEPTION 'ESIGN_FAILED: lot % moves % → % with the actor''s own % e-signature on the lot, recorded now', NEW.lot_no, OLD.status, NEW.status, mv.esign_meaning
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  -- EXPIRED → REJECTED carries its decision record (QC disposition for material lots, QA rejection for FG / return lots).
  IF OLD.status = 'EXPIRED' THEN
    IF lot_scope = 'MATERIAL' AND NOT EXISTS (
         SELECT 1 FROM qc.dispositions d WHERE d.lot_id = NEW.id AND d.tx_id = txid_current() AND d.from_status = 'EXPIRED' AND d.decision = 'REJECTED') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: lot % moves EXPIRED → REJECTED only with a QC Manager disposition', NEW.lot_no USING ERRCODE = 'P0001';
    END IF;
    IF lot_scope <> 'MATERIAL' AND NOT EXISTS (
         SELECT 1 FROM qa.lot_rejections r WHERE r.lot_id = NEW.id AND r.tx_id = txid_current() AND r.from_status = 'EXPIRED') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: lot % moves EXPIRED → REJECTED only with a QA Manager rejection', NEW.lot_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------- nightly job: RELEASED → EXPIRED too
-- An FG lot is RELEASED, never APPROVED, so without this it would never become EXPIRED for QA to reject (agent default
-- 2026-11-30, PENDING OWNER; dispatch already refuses an FG lot past expiry whatever its status, 0035). 0041's guard,
-- with RELEASED added to the moves into EXPIRED.
CREATE OR REPLACE FUNCTION inv.guard_lot_date_status() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  today DATE := core.company_today();
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('RETEST_DUE', 'EXPIRED') THEN
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status = 'APPROVED' AND NEW.status IN ('RETEST_DUE', 'EXPIRED')) OR (OLD.status IN ('RETEST_DUE', 'RELEASED') AND NEW.status = 'EXPIRED')) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: lot % cannot move % → %', NEW.lot_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF core.current_user_id() IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FORBIDDEN: lot % moves % → % only by the nightly job (SYSTEM)', NEW.lot_no, OLD.status, NEW.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'EXPIRED' AND (NEW.expiry_date IS NULL OR NEW.expiry_date > today) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % has not reached its expiry date', NEW.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'RETEST_DUE' AND (NEW.retest_date IS NULL OR NEW.retest_date > today) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % has not reached its retest date', NEW.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'RETEST_DUE' AND NEW.expiry_date IS NOT NULL AND NEW.expiry_date <= today THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: lot % has reached its expiry date; it moves to EXPIRED', NEW.lot_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------- expiry date never changes
CREATE FUNCTION inv.guard_lot_expiry_fixed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.expiry_date IS DISTINCT FROM OLD.expiry_date THEN
    RAISE EXCEPTION 'EXPIRY_LOCKED: lot %''s expiry date is never changed or extended', NEW.lot_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_lot_expiry_fixed BEFORE UPDATE OF expiry_date ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION inv.guard_lot_expiry_fixed();

-- ---------------------------------------------------------------- QC: dispositions from EXPIRED (material lots)
ALTER TABLE qc.dispositions DROP CONSTRAINT dispositions_from_status_check;
ALTER TABLE qc.dispositions ADD CONSTRAINT dispositions_from_status_check CHECK (from_status IN ('QUARANTINE', 'UNDER_TEST', 'HOLD', 'EXPIRED'));
ALTER TABLE qc.dispositions DROP CONSTRAINT disposition_request_from_test;
ALTER TABLE qc.dispositions ADD CONSTRAINT disposition_request_from_test CHECK ((from_status IN ('HOLD', 'EXPIRED')) = (sample_request_id IS NULL));
ALTER TABLE qc.dispositions DROP CONSTRAINT dispositions_reject_category_check;
ALTER TABLE qc.dispositions ADD CONSTRAINT dispositions_reject_category_check
  CHECK (reject_category IN ('DAMAGED_CONTAINER', 'LABELLING', 'SEAL_BROKEN', 'CONTAMINATION', 'COA_MISMATCH', 'VENDOR_ISSUE', 'EXPIRED', 'OTHER'));
ALTER TABLE qc.dispositions DROP CONSTRAINT disposition_category_described;
ALTER TABLE qc.dispositions ADD CONSTRAINT disposition_category_described
  CHECK ((reject_description IS NULL OR reject_category IS NOT NULL) AND (reject_category IS NULL OR reject_category = 'EXPIRED' OR reject_description IS NOT NULL));
ALTER TABLE qc.dispositions ADD CONSTRAINT disposition_expired_rejects
  CHECK (from_status <> 'EXPIRED' OR (decision = 'REJECTED' AND reject_category = 'EXPIRED'));

-- Category EXPIRED only for a lot whose expiry date is reached (0038's guard checks everything else).
CREATE FUNCTION qc.guard_disposition_expired() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lot RECORD;
BEGIN
  IF NEW.reject_category IS DISTINCT FROM 'EXPIRED' THEN
    RETURN NEW;
  END IF;
  SELECT lot_no, expiry_date INTO lot FROM inv.lots WHERE id = NEW.lot_id;
  IF lot.expiry_date IS NULL OR lot.expiry_date > core.company_today() THEN
    RAISE EXCEPTION 'LOT_NOT_EXPIRED: lot % has not reached its expiry date; choose another reason category', lot.lot_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_disposition_expired BEFORE INSERT ON qc.dispositions FOR EACH ROW EXECUTE FUNCTION qc.guard_disposition_expired();

-- ---------------------------------------------------------------- QA: rejection of FG and return lots (insert-only)
CREATE TABLE qa.lot_rejections (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT       NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  lot_id            BIGINT       NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  from_status       TEXT         NOT NULL CHECK (from_status IN ('EXPIRED')),
  reason_category   TEXT         NOT NULL CHECK (reason_category IN ('EXPIRED')),
  description       TEXT         CHECK (length(trim(description)) BETWEEN 10 AND 2000),
  reason            TEXT         NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  esign_id          BIGINT       NOT NULL UNIQUE REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  decided_by        BIGINT       NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  decided_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  tx_id             BIGINT       NOT NULL DEFAULT txid_current(),
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_by        BIGINT       NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_by        BIGINT       NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CONSTRAINT lot_rejection_expired_category CHECK (from_status <> 'EXPIRED' OR reason_category = 'EXPIRED')
);
CREATE INDEX lot_rejections_lot_idx ON qa.lot_rejections (lot_id, id);
SELECT core.enable_audit('qa.lot_rejections');
SELECT core.forbid_delete('qa.lot_rejections');

CREATE FUNCTION qa.guard_lot_rejection() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  lot RECORD;
  sig RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: a QA lot rejection is never changed' USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id, lot_no, status, expiry_date INTO lot FROM inv.lots WHERE id = NEW.lot_id;
  IF lot.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the lot is not in this company' USING ERRCODE = 'P0001';
  END IF;
  IF inv.lot_scope(NEW.lot_id) = 'MATERIAL' THEN
    RAISE EXCEPTION 'MATERIAL_LOT_QC_DECIDES: lot % is a material lot; the QC Manager rejects it', lot.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF lot.status IS DISTINCT FROM NEW.from_status THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: lot % is %, not %', lot.lot_no, lot.status, NEW.from_status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.reason_category = 'EXPIRED' AND (lot.expiry_date IS NULL OR lot.expiry_date > core.company_today()) THEN
    RAISE EXCEPTION 'LOT_NOT_EXPIRED: lot % has not reached its expiry date', lot.lot_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.decided_by IS DISTINCT FROM core.current_user_id() OR NOT core.user_holds_key(NEW.decided_by, 'qa.lot.reject_fg') THEN
    RAISE EXCEPTION 'FORBIDDEN: a finished-goods or return lot is rejected by the signed-in holder of qa.lot.reject_fg' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.tx_id IS DISTINCT FROM txid_current() OR NEW.decided_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a rejection is stamped when it is made' USING ERRCODE = 'P0001';
  END IF;
  SELECT user_id, meaning, reason, record_table, record_id, tx_id INTO sig FROM core.e_signatures WHERE id = NEW.esign_id;
  IF sig.user_id IS DISTINCT FROM NEW.decided_by OR sig.meaning IS DISTINCT FROM 'REJECTED' OR sig.reason IS DISTINCT FROM NEW.reason
     OR sig.record_table IS DISTINCT FROM 'inv.lots' OR sig.record_id IS DISTINCT FROM NEW.lot_id::text OR sig.tx_id IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'ESIGN_FAILED: a rejection needs the QA Manager''s own REJECTED e-signature on the lot, recorded now' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_lot_rejection BEFORE INSERT OR UPDATE ON qa.lot_rejections FOR EACH ROW EXECUTE FUNCTION qa.guard_lot_rejection();

-- At commit: the lot is REJECTED.
CREATE FUNCTION qa.check_lot_rejection_applied() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM inv.lots WHERE id = NEW.lot_id) IS DISTINCT FROM 'REJECTED' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: lot % is REJECTED in the same transaction as its QA rejection', NEW.lot_id USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_lot_rejection_applied AFTER INSERT ON qa.lot_rejections
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa.check_lot_rejection_applied();

-- QC dispositions from EXPIRED must leave the lot REJECTED too: 0038's check_disposition_applied covers it (status = decision).

-- Named to fire after the specific lot guards (same-event triggers fire in name order), so their messages come first.
CREATE TRIGGER guard_lot_zz_move_key BEFORE UPDATE OF status ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION inv.guard_lot_move_key();
