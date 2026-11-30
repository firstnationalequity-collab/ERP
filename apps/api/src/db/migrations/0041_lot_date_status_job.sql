-- 0041_lot_date_status_job: M4 task 5 (docs/build-plan.md M4; architecture §4 "Lot status": APPROVED → RETEST_DUE /
-- EXPIRED, nightly job, SYSTEM user). The use-time checks (LOT_EXPIRED / LOT_RETEST_DUE at issue, reservation and
-- dispatch) are 0035; this job only updates statuses.
--   1. inv.lots: APPROVED → RETEST_DUE, APPROVED → EXPIRED and RETEST_DUE → EXPIRED are made only by the SYSTEM user,
--      only when the date is reached (on or before the company's today, Asia/Karachi). RETEST_DUE only while the
--      expiry is not reached (a lot past both dates goes straight to EXPIRED). No other move enters RETEST_DUE or
--      EXPIRED (RETEST_DUE → UNDER_TEST, the re-sample, stays 0036's).
--   2. qc.sample_requests: source RETEST. Opened only by the SYSTEM user, for a RETEST_DUE lot, in the transaction
--      that moved it there (ref_doc_id = that core.status_history row). Cancelled only when its lot expires in the
--      same transaction (RETEST_DUE → EXPIRED by the job).
-- The service checks the same (jobs/lot-dates.job.ts, engines/inventory markLotByDate, qc openRetestSampleRequest).

-- ---------------------------------------------------------------- 1. lot moves by date
CREATE FUNCTION inv.guard_lot_date_status() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  today DATE := core.company_today();
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('RETEST_DUE', 'EXPIRED') THEN
    RETURN NEW;
  END IF;
  IF NOT ((OLD.status = 'APPROVED' AND NEW.status IN ('RETEST_DUE', 'EXPIRED')) OR (OLD.status = 'RETEST_DUE' AND NEW.status = 'EXPIRED')) THEN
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
CREATE TRIGGER guard_lot_date_status BEFORE UPDATE OF status ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION inv.guard_lot_date_status();

-- ---------------------------------------------------------------- 2. RETEST sample requests
ALTER TABLE qc.sample_requests DROP CONSTRAINT sample_requests_ref_doc_type_check;
ALTER TABLE qc.sample_requests ADD CONSTRAINT sample_requests_ref_doc_type_check CHECK (ref_doc_type IN ('GRN', 'PRODUCTION_OUTPUT', 'RETEST'));

CREATE FUNCTION qc.guard_retest_request() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF core.current_user_id() IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'FORBIDDEN: a re-test sample request is opened only by the nightly job (SYSTEM)' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT status FROM inv.lots WHERE id = NEW.lot_id) IS DISTINCT FROM 'RETEST_DUE' THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a re-test sample request is opened for a RETEST_DUE lot' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.status_history h
                  WHERE h.id = NEW.ref_doc_id AND h.entity_table = 'inv.lots' AND h.entity_id = NEW.lot_id::text
                    AND h.from_status = 'APPROVED' AND h.to_status = 'RETEST_DUE' AND h.tx_id = txid_current()) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a re-test sample request names the move of its lot to RETEST_DUE, made now' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_retest_request BEFORE INSERT ON qc.sample_requests
  FOR EACH ROW WHEN (NEW.ref_doc_type = 'RETEST') EXECUTE FUNCTION qc.guard_retest_request();

-- 0038 + RETEST: an OPEN re-test request is cancelled only by its lot expiring in the same transaction.
CREATE OR REPLACE FUNCTION qc.check_sample_request_cancelled() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM qc.dispositions d WHERE d.sample_request_id = NEW.id AND d.from_status = 'QUARANTINE'
                AND d.decision = 'REJECTED' AND d.tx_id = txid_current()) THEN
    RETURN NULL;
  END IF;
  IF NEW.ref_doc_type = 'RETEST' THEN
    IF NOT EXISTS (SELECT 1 FROM core.status_history h
                    WHERE h.entity_table = 'inv.lots' AND h.entity_id = NEW.lot_id::text
                      AND h.from_status = 'RETEST_DUE' AND h.to_status = 'EXPIRED' AND h.tx_id = txid_current()) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: re-test sample request % is cancelled only when its lot expires', NEW.id USING ERRCODE = 'P0001';
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.ref_doc_type = 'GRN' AND NOT EXISTS (SELECT 1 FROM purch.grns g WHERE g.id = NEW.ref_doc_id AND g.status = 'REVERSED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: sample request % is cancelled only by reversing its GRN or rejecting its lot', NEW.id USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
