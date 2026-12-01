-- QA deviations and batch disposition. 0060 on the stacked branch supplies the BMR.
CREATE TABLE qa.deviations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  doc_no TEXT NOT NULL CHECK (length(trim(doc_no)) BETWEEN 1 AND 40),
  order_id BIGINT NOT NULL REFERENCES prod.production_orders(id),
  lot_id BIGINT REFERENCES inv.lots(id),
  stage_id BIGINT REFERENCES prod.batch_stages(id),
  category TEXT NOT NULL CHECK (category IN ('YIELD_OUT_OF_RANGE', 'PROCESS', 'EQUIPMENT', 'MATERIAL', 'DOCUMENTATION', 'OTHER')),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 10 AND 2000),
  impact_assessment TEXT CHECK (length(trim(impact_assessment)) BETWEEN 10 AND 2000),
  capa TEXT CHECK (length(trim(capa)) BETWEEN 3 AND 2000),
  conclusion TEXT CHECK (length(trim(conclusion)) BETWEEN 3 AND 500),
  closed_by BIGINT REFERENCES core.users(id),
  closed_at TIMESTAMPTZ,
  close_esign_id BIGINT UNIQUE REFERENCES core.e_signatures(id),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'UNDER_REVIEW', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  UNIQUE (company_id, doc_no),
  CHECK ((status = 'OPEN' AND impact_assessment IS NULL AND capa IS NULL)
      OR (status <> 'OPEN' AND impact_assessment IS NOT NULL AND capa IS NOT NULL)),
  CHECK ((status = 'CLOSED' AND conclusion IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL AND close_esign_id IS NOT NULL)
      OR (status <> 'CLOSED' AND conclusion IS NULL AND closed_by IS NULL AND closed_at IS NULL AND close_esign_id IS NULL))
);
CREATE INDEX deviations_order_idx ON qa.deviations (order_id, status);
SELECT core.enable_audit('qa.deviations');
SELECT core.enable_touch('qa.deviations');
SELECT core.forbid_delete('qa.deviations');
SELECT core.require_transition('qa.deviations');

CREATE FUNCTION qa.guard_deviation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  batch RECORD;
  sig RECORD;
  actor BIGINT := core.current_user_id();
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'CLOSED' OR NEW.status = OLD.status THEN
      RAISE EXCEPTION 'RECORD_LOCKED: use a deviation action; closed deviations are immutable' USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.id, NEW.company_id, NEW.doc_no, NEW.order_id, NEW.lot_id, NEW.stage_id, NEW.category, NEW.description, NEW.created_at, NEW.created_by)
       IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.doc_no, OLD.order_id, OLD.lot_id, OLD.stage_id, OLD.category, OLD.description, OLD.created_at, OLD.created_by) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: the raised deviation is immutable' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  SELECT status, company_id INTO batch FROM prod.production_orders WHERE id = NEW.order_id FOR UPDATE;
  IF batch.company_id IS DISTINCT FROM NEW.company_id OR batch.company_id IS DISTINCT FROM core.current_company_id() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the batch belongs to another company or is missing' USING ERRCODE = 'P0001';
  END IF;
  IF batch.status IN ('RELEASED_FOR_SALE', 'REJECTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: deviations are locked after the batch decision' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'OPEN' OR NEW.created_by IS DISTINCT FROM actor OR NEW.created_at IS DISTINCT FROM now() THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a deviation is raised OPEN by the current actor' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.stage_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM prod.batch_stages WHERE id = NEW.stage_id AND order_id = NEW.order_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the stage is not on this batch' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.lot_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM prod.production_outputs WHERE order_id = NEW.order_id AND lot_id = NEW.lot_id
      UNION ALL SELECT 1 FROM prod.production_order_lots WHERE order_id = NEW.order_id AND lot_id = NEW.lot_id
    ) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the lot is not on this batch' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NOT ((OLD.status = 'OPEN' AND NEW.status = 'UNDER_REVIEW') OR (OLD.status = 'UNDER_REVIEW' AND NEW.status = 'CLOSED')) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: review the deviation before closing it' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' THEN
    IF NOT core.user_holds_key(actor, 'qa.deviation.close') OR NEW.closed_by IS DISTINCT FROM actor THEN
      RAISE EXCEPTION 'FORBIDDEN: closing needs qa.deviation.close' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.created_by = actor THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the raiser cannot close the deviation' USING ERRCODE = 'P0001';
    END IF;
    IF (NEW.impact_assessment, NEW.capa) IS DISTINCT FROM (OLD.impact_assessment, OLD.capa) THEN
      RAISE EXCEPTION 'RECORD_LOCKED: closing records only the conclusion and signature' USING ERRCODE = 'P0001';
    END IF;
    NEW.closed_at := now();
    SELECT * INTO sig FROM core.e_signatures WHERE id = NEW.close_esign_id;
    IF sig.company_id IS DISTINCT FROM NEW.company_id OR sig.user_id IS DISTINCT FROM actor OR sig.meaning IS DISTINCT FROM 'APPROVED'
       OR sig.record_table IS DISTINCT FROM 'qa.deviations' OR sig.record_id IS DISTINCT FROM NEW.id::text
       OR sig.reason IS DISTINCT FROM NEW.conclusion OR sig.tx_id IS DISTINCT FROM txid_current() THEN
      RAISE EXCEPTION 'ESIGN_FAILED: closing needs the QA Manager''s own APPROVED signature and conclusion' USING ERRCODE = 'P0001';
    END IF;
  ELSIF NOT core.user_holds_key(actor, 'qa.deviation.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: raising or reviewing needs qa.deviation.manage' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_deviation BEFORE INSERT OR UPDATE ON qa.deviations FOR EACH ROW EXECUTE FUNCTION qa.guard_deviation();

CREATE FUNCTION qa.has_closed_yield_deviation(p_order BIGINT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM qa.deviations WHERE order_id = p_order AND category = 'YIELD_OUT_OF_RANGE' AND status = 'CLOSED')
$$;

CREATE OR REPLACE FUNCTION prod.guard_order_close() RETURNS trigger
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
  IF NOT out.yield_in_range AND NOT qa.has_closed_yield_deviation(NEW.id) THEN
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


ALTER TABLE qa.lot_rejections DROP CONSTRAINT lot_rejections_from_status_check;
ALTER TABLE qa.lot_rejections ADD CONSTRAINT lot_rejections_from_status_check CHECK (from_status IN ('EXPIRED', 'UNDER_TEST', 'HOLD'));
ALTER TABLE qa.lot_rejections DROP CONSTRAINT lot_rejections_reason_category_check;
ALTER TABLE qa.lot_rejections ADD CONSTRAINT lot_rejections_reason_category_check CHECK (reason_category IN ('EXPIRED', 'OTHER'));

CREATE OR REPLACE FUNCTION inv.lot_moves()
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
    ('UNDER_TEST', 'REJECTED',   'FG',       'qa.lot.reject_fg',    'REJECTED',  true),
    ('HOLD', 'UNDER_TEST', 'FG', 'qa.batch.release', 'RELEASED', true),
    -- Nightly job (0041)
    ('APPROVED',   'RETEST_DUE', 'ANY',      'SYSTEM',               NULL,        true),
    ('APPROVED',   'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    ('RETEST_DUE', 'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    ('RELEASED',   'EXPIRED',    'ANY',      'SYSTEM',               NULL,        true),
    -- Disposal with the QA witness (0020 checks the witness)
    ('REJECTED',   'DESTROYED',  'ANY',      'inv.lot.dispose',      NULL,        false),
    ('REJECTED',   'RETURNED',   'ANY',      'inv.lot.dispose',      NULL,        false)
$$;

CREATE TABLE qa.batch_releases (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id BIGINT NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies(id),
  order_id BIGINT NOT NULL UNIQUE REFERENCES prod.production_orders(id),
  lot_id BIGINT NOT NULL UNIQUE REFERENCES inv.lots(id),
  decision TEXT NOT NULL CHECK (decision IN ('RELEASED_FOR_SALE', 'REJECTED')),
  esign_id BIGINT NOT NULL UNIQUE REFERENCES core.e_signatures(id),
  tx_id BIGINT NOT NULL DEFAULT txid_current(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by BIGINT NOT NULL DEFAULT core.current_user_id() REFERENCES core.users(id)
);
SELECT core.enable_audit('qa.batch_releases');
SELECT core.make_append_only('qa.batch_releases');

-- Return the blocking checks independently for the UI and the database guards.
CREATE FUNCTION qa.batch_release_checks(p_order BIGINT, p_actor BIGINT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH batch AS (
    SELECT b.id, b.status, l.id AS lot_id, l.status AS lot_status, l.expiry_date, l.batch_closed_at
    FROM prod.production_orders b
    LEFT JOIN prod.production_outputs p ON p.order_id = b.id AND p.status = 'VERIFIED'
    LEFT JOIN inv.lots l ON l.id = p.lot_id WHERE b.id = p_order
  ), request AS (
    SELECT q.id, q.spec_id FROM qc.sample_requests q JOIN batch b ON b.lot_id = q.lot_id
    WHERE q.status = 'SAMPLED' ORDER BY q.id DESC LIMIT 1
  ), evidence AS (
    SELECT t.id, x.result_id, x.passed, v.id AS review_id,
           COALESCE(qc.result_invalidated(x.result_id), false) AS invalidated
    FROM request r JOIN qc.spec_tests t ON t.spec_id = r.spec_id
    LEFT JOIN LATERAL qc.latest_results(r.id) x ON x.spec_test_id = t.id
    LEFT JOIN qc.result_reviews v ON v.result_id = x.result_id
  )
  SELECT jsonb_build_object(
    'batchClosed', b.status = 'AWAITING_QA' AND b.batch_closed_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM prod.batch_closes c WHERE c.order_id = b.id AND c.lot_id = b.lot_id
    ),
    'lotReady', COALESCE(b.lot_status = 'UNDER_TEST' OR (b.lot_status = 'HOLD' AND EXISTS (
      SELECT 1 FROM qc.oos_investigations o WHERE o.lot_id = b.lot_id AND o.status = 'CLOSED' AND o.outcome = 'INVALIDATED'
    )), false),
    'notExpired', COALESCE(b.expiry_date > core.today(), true),
    'deviationsClosed', NOT EXISTS (SELECT 1 FROM qa.deviations d WHERE d.order_id = b.id AND d.status <> 'CLOSED'),
    'currentBmr', EXISTS (SELECT 1 FROM prod.batch_records r WHERE r.order_id = b.id AND r.status = 'CURRENT'),
    'allResults', COALESCE((SELECT bool_and(result_id IS NOT NULL AND NOT invalidated) FROM evidence), false),
    'allReviewed', COALESCE((SELECT bool_and(review_id IS NOT NULL) FROM evidence), false),
    'allPassing', COALESCE((SELECT bool_and(passed IS TRUE AND NOT invalidated) FROM evidence), false),
    'noOpenOos', NOT EXISTS (
      SELECT 1 FROM qc.sample_requests q JOIN qc.results r ON r.sample_request_id = q.id
      LEFT JOIN qc.oos_investigations o ON o.result_id = r.id
      WHERE q.lot_id = b.lot_id AND NOT r.passed AND o.status IS DISTINCT FROM 'CLOSED'
    ) AND NOT EXISTS (SELECT 1 FROM qc.oos_investigations o WHERE o.lot_id = b.lot_id AND o.status = 'OPEN'),
    'independent', NOT EXISTS (
      SELECT 1 FROM prod.production_outputs o WHERE o.order_id = b.id AND p_actor IN (o.created_by, o.checked_by)
    ) AND NOT EXISTS (
      SELECT 1 FROM prod.batch_closes c JOIN core.approval_steps s ON s.approval_id = c.approval_id
       WHERE c.order_id = b.id AND p_actor IN (c.created_by, s.acted_by)
    ) AND NOT EXISTS (
      SELECT 1 FROM qc.sample_requests q JOIN qc.results r ON r.sample_request_id = q.id
      LEFT JOIN qc.result_reviews v ON v.result_id = r.id
      WHERE q.lot_id = b.lot_id AND p_actor IN (r.entered_by, v.reviewed_by)
    )
  ) FROM batch b
$$;

CREATE FUNCTION qa.assert_batch_release(p_order BIGINT, p_actor BIGINT) RETURNS VOID LANGUAGE plpgsql STABLE AS $$
DECLARE
  c JSONB := qa.batch_release_checks(p_order, p_actor);
BEGIN
  IF (c->>'batchClosed')::BOOLEAN IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'BATCH_NOT_CLOSED: close the batch before QA release' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'independent')::BOOLEAN THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: an output, close or QC signer cannot release the batch' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'notExpired')::BOOLEAN THEN
    RAISE EXCEPTION 'LOT_EXPIRED: the finished-goods lot has expired' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'deviationsClosed')::BOOLEAN THEN
    RAISE EXCEPTION 'OPEN_DEVIATIONS: close every batch deviation before release' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'currentBmr')::BOOLEAN THEN
    RAISE EXCEPTION 'BMR_REQUIRED: generate the current BMR before release' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'noOpenOos')::BOOLEAN THEN
    RAISE EXCEPTION 'OOS_OPEN: the lot has an open OOS investigation' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'allResults')::BOOLEAN THEN
    RAISE EXCEPTION 'QC_RESULTS_INCOMPLETE: every pinned test needs a valid result' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'allReviewed')::BOOLEAN THEN
    RAISE EXCEPTION 'QC_RESULTS_NOT_REVIEWED: review all latest results before release' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'allPassing')::BOOLEAN THEN
    RAISE EXCEPTION 'QC_TEST_FAILED: every latest result must pass' USING ERRCODE = 'P0001';
  ELSIF NOT (c->>'lotReady')::BOOLEAN THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the FG lot is not ready for QA release' USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION qa.guard_batch_release_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  batch RECORD;
  sig RECORD;
  actor BIGINT := core.current_user_id();
  key TEXT := CASE WHEN NEW.decision = 'REJECTED' THEN 'qa.lot.reject_fg' ELSE 'qa.batch.release' END;
BEGIN
  SELECT company_id, status INTO batch FROM prod.production_orders WHERE id = NEW.order_id FOR UPDATE;
  IF batch.company_id IS DISTINCT FROM NEW.company_id OR batch.company_id IS DISTINCT FROM core.current_company_id()
     OR NOT EXISTS (SELECT 1 FROM prod.production_outputs o WHERE o.order_id = NEW.order_id AND o.lot_id = NEW.lot_id AND o.status = 'VERIFIED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the FG lot must come from this batch' USING ERRCODE = 'P0001';
  END IF;
  IF NOT core.user_holds_key(actor, key) OR NEW.created_by IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'FORBIDDEN: QA decision needs %', key USING ERRCODE = 'P0001';
  END IF;
  IF batch.status <> 'AWAITING_QA' THEN
    RAISE EXCEPTION 'BATCH_NOT_CLOSED: the batch must be awaiting QA' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.tx_id IS DISTINCT FROM txid_current() OR NEW.created_at IS DISTINCT FROM now() THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: record the QA decision in this transaction' USING ERRCODE = 'P0001';
  END IF;
  PERFORM 1 FROM inv.lots WHERE id = NEW.lot_id FOR UPDATE;
  SELECT * INTO sig FROM core.e_signatures WHERE id = NEW.esign_id;
  IF sig.company_id IS DISTINCT FROM NEW.company_id OR sig.user_id IS DISTINCT FROM actor OR sig.record_table IS DISTINCT FROM 'inv.lots'
     OR sig.record_id IS DISTINCT FROM NEW.lot_id::text OR sig.tx_id IS DISTINCT FROM txid_current()
     OR sig.meaning IS DISTINCT FROM (CASE WHEN NEW.decision = 'REJECTED' THEN 'REJECTED' ELSE 'RELEASED' END) THEN
    RAISE EXCEPTION 'ESIGN_FAILED: the QA decision needs the actor''s current e-signature on the lot' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.decision = 'RELEASED_FOR_SALE' THEN
    PERFORM qa.assert_batch_release(NEW.order_id, actor);
  ELSIF NOT (qa.batch_release_checks(NEW.order_id, actor)->>'noOpenOos')::BOOLEAN THEN
    RAISE EXCEPTION 'OOS_OPEN: resolve the OOS investigation before QA rejection' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_batch_release_record BEFORE INSERT ON qa.batch_releases FOR EACH ROW EXECUTE FUNCTION qa.guard_batch_release_record();

CREATE FUNCTION qa.guard_lot_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor BIGINT := core.current_user_id();
  scope TEXT;
  batch_id BIGINT;
  decision RECORD;
  h RECORD;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR OLD.status NOT IN ('UNDER_TEST', 'HOLD')
     OR NEW.status NOT IN ('RELEASED', 'REJECTED', 'UNDER_TEST') THEN RETURN NEW; END IF;
  scope := inv.lot_scope(OLD.id);
  IF scope = 'MATERIAL' THEN RETURN NEW; END IF;
  SELECT actor_id, esign_id, reason INTO h FROM core.status_history
   WHERE entity_table = 'inv.lots' AND entity_id = OLD.id::text AND from_status = OLD.status
     AND to_status = NEW.status AND tx_id = txid_current() ORDER BY id DESC LIMIT 1;
  IF h.actor_id IS DISTINCT FROM actor THEN
    RAISE EXCEPTION 'FORBIDDEN: QA decisions must use the transaction actor' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'REJECTED' AND NOT EXISTS (
    SELECT 1 FROM qa.lot_rejections r WHERE r.lot_id = OLD.id AND r.tx_id = txid_current()
      AND r.from_status = OLD.status AND r.esign_id = h.esign_id
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the lot needs its QA rejection record' USING ERRCODE = 'P0001';
  END IF;
  IF scope = 'RETURN' THEN
    IF NEW.status = 'RELEASED' AND NOT EXISTS (SELECT 1 FROM core.e_signatures s WHERE s.id = h.esign_id AND s.reason = h.reason) THEN
      RAISE EXCEPTION 'ESIGN_FAILED: a return lot assessment must be signed' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT b.id INTO batch_id FROM prod.production_orders b
    JOIN prod.production_outputs o ON o.order_id = b.id AND o.status = 'VERIFIED'
    WHERE o.lot_id = OLD.id FOR UPDATE OF b;
  IF NEW.status <> 'REJECTED' THEN PERFORM qa.assert_batch_release(batch_id, actor); END IF;
  IF batch_id IS NOT NULL THEN
    SELECT * INTO decision FROM qa.batch_releases WHERE order_id = batch_id AND tx_id = txid_current()
      AND esign_id = h.esign_id AND created_by = actor;
    IF decision.decision IS DISTINCT FROM (CASE WHEN NEW.status = 'REJECTED' THEN 'REJECTED' ELSE 'RELEASED_FOR_SALE' END) THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: the lot needs its matching QA batch decision' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_lot_zzz_qa_decision BEFORE UPDATE OF status ON inv.lots
  FOR EACH ROW EXECUTE FUNCTION qa.guard_lot_decision();

CREATE FUNCTION qa.guard_batch_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('RELEASED_FOR_SALE', 'REJECTED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the QA batch decision is final' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status IN ('RELEASED_FOR_SALE', 'REJECTED') AND (OLD.status <> 'AWAITING_QA' OR NOT EXISTS (
    SELECT 1 FROM qa.batch_releases d JOIN inv.lots l ON l.id = d.lot_id
     WHERE d.order_id = NEW.id AND d.decision = NEW.status AND d.created_by = core.current_user_id()
       AND d.tx_id = txid_current() AND l.status = CASE WHEN NEW.status = 'REJECTED' THEN 'REJECTED' ELSE 'RELEASED' END
  )) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the order needs its matching QA lot decision' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_order_qa BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION qa.guard_batch_decision();

CREATE FUNCTION qa.check_batch_release_applied() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT status FROM prod.production_orders WHERE id = NEW.order_id) IS DISTINCT FROM NEW.decision
     OR (SELECT status FROM inv.lots WHERE id = NEW.lot_id) IS DISTINCT FROM (CASE WHEN NEW.decision = 'REJECTED' THEN 'REJECTED' ELSE 'RELEASED' END) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: the batch and lot must reflect the same QA decision' USING ERRCODE = 'P0001';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_batch_release_applied AFTER INSERT ON qa.batch_releases
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa.check_batch_release_applied();

-- Serialize result writes with a QA decision and preserve its QC evidence afterwards.
CREATE FUNCTION qa.guard_fg_qc_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  request_id BIGINT;
  lot_status TEXT;
BEGIN
  IF TG_TABLE_NAME = 'result_reviews' THEN
    SELECT sample_request_id INTO request_id FROM qc.results WHERE id = NEW.result_id;
  ELSE
    request_id := NEW.sample_request_id;
  END IF;
  SELECT l.status INTO lot_status FROM qc.sample_requests q
    JOIN inv.lots l ON l.id = q.lot_id
    JOIN prod.production_outputs o ON o.lot_id = l.id AND o.status = 'VERIFIED'
    WHERE q.id = request_id FOR UPDATE OF l;
  IF lot_status IN ('RELEASED','REJECTED','EXPIRED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: QC evidence is locked after the QA lot decision' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_fg_qc_evidence BEFORE INSERT ON qc.results FOR EACH ROW EXECUTE FUNCTION qa.guard_fg_qc_evidence();
CREATE TRIGGER guard_fg_qc_evidence BEFORE INSERT ON qc.result_reviews FOR EACH ROW EXECUTE FUNCTION qa.guard_fg_qc_evidence();
