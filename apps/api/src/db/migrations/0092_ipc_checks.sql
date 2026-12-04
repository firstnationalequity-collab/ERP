-- 0092_ipc_checks (owner 2026-12-04, PRD-05: IPC results against limits).
--
-- A formula stage (0056 routing) lists its in-process control checks with numeric limits: name, unit, lower and / or
-- upper limit (inclusive). Edited with the routing while the formula is DRAFT, approved with it, copied to new versions.
-- At stage sign-off the person signing enters one result per check of the stage (prod.ipc_results, copied limits,
-- written in the same transaction as the signature, never changed). A result outside its limits is flagged, and the
-- stage is then signed only when it names an OPEN deviation of the batch (prod.batch_stages.ipc_deviation_id;
-- DEVIATION_REQUIRED / DEVIATION_NOT_OPEN, as for extra issues, 0077). The DB re-checks at commit: every check has a
-- result, the flags match the limits, and an out-of-limit stage names an OPEN deviation of its batch.

-- ---------------------------------------------------------------- checks on the formula stage
CREATE TABLE master.formula_stage_ipc_checks (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id        BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  formula_id        BIGINT        NOT NULL REFERENCES master.master_formulas (id) ON DELETE RESTRICT,
  formula_stage_id  BIGINT        NOT NULL REFERENCES master.master_formula_stages (id) ON DELETE CASCADE,
  seq               INTEGER       NOT NULL CHECK (seq >= 1),
  name              TEXT          NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 100),
  unit              TEXT          CHECK (unit IS NULL OR length(trim(unit)) BETWEEN 1 AND 20),
  lower_limit       NUMERIC(18,4),
  upper_limit       NUMERIC(18,4),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by        BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (formula_stage_id, seq),
  CHECK (lower_limit IS NOT NULL OR upper_limit IS NOT NULL),
  CHECK (lower_limit IS NULL OR upper_limit IS NULL OR lower_limit <= upper_limit)
);
CREATE INDEX formula_stage_ipc_checks_formula_idx ON master.formula_stage_ipc_checks (formula_id);
SELECT core.enable_audit('master.formula_stage_ipc_checks');
SELECT core.enable_touch('master.formula_stage_ipc_checks');

-- Checks change only while their formula is DRAFT, and belong to a stage of that formula.
CREATE FUNCTION master.guard_formula_stage_ipc_checks() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  fid BIGINT;
  st  TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN fid := OLD.formula_id; ELSE fid := NEW.formula_id; END IF;
  SELECT status INTO st FROM master.master_formulas WHERE id = fid;
  IF st IS DISTINCT FROM 'DRAFT' OR (TG_OP = 'UPDATE' AND (OLD.formula_id, OLD.formula_stage_id) IS DISTINCT FROM (NEW.formula_id, NEW.formula_stage_id)) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the IPC checks of a % master formula cannot change; create a new version', coalesce(st, 'missing')
      USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT EXISTS (SELECT 1 FROM master.master_formula_stages s WHERE s.id = NEW.formula_stage_id AND s.formula_id = NEW.formula_id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an IPC check belongs to a stage of its formula' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_formula_stage_ipc_checks BEFORE INSERT OR UPDATE OR DELETE ON master.formula_stage_ipc_checks
  FOR EACH ROW EXECUTE FUNCTION master.guard_formula_stage_ipc_checks();

-- ---------------------------------------------------------------- results at sign-off
ALTER TABLE prod.batch_stages ADD COLUMN ipc_deviation_id BIGINT REFERENCES qa.deviations (id) ON DELETE RESTRICT;
ALTER TABLE prod.batch_stages ADD CONSTRAINT batch_stages_ipc_deviation_signed CHECK (status = 'SIGNED' OR ipc_deviation_id IS NULL);

CREATE TABLE prod.ipc_results (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id      BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id        BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  batch_stage_id  BIGINT        NOT NULL REFERENCES prod.batch_stages (id) ON DELETE RESTRICT,
  ipc_check_id    BIGINT        NOT NULL REFERENCES master.formula_stage_ipc_checks (id) ON DELETE RESTRICT,
  name            TEXT          NOT NULL,
  unit            TEXT,
  lower_limit     NUMERIC(18,4),
  upper_limit     NUMERIC(18,4),
  result_value    NUMERIC(18,4) NOT NULL,
  within_limits   BOOLEAN       NOT NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (batch_stage_id, ipc_check_id),
  CHECK (within_limits = ((lower_limit IS NULL OR result_value >= lower_limit) AND (upper_limit IS NULL OR result_value <= upper_limit)))
);
CREATE INDEX ipc_results_order_idx ON prod.ipc_results (order_id);
SELECT core.enable_audit('prod.ipc_results');
SELECT core.make_append_only('prod.ipc_results');

-- A result is written for a PENDING stage of its batch (the sign-off transaction), for a check of that stage's formula
-- stage, with the check's name, unit and limits copied.
CREATE FUNCTION prod.guard_ipc_results() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
  c RECORD;
BEGIN
  SELECT order_id, formula_stage_id, status, company_id INTO s FROM prod.batch_stages WHERE id = NEW.batch_stage_id;
  SELECT formula_stage_id, name, unit, lower_limit, upper_limit INTO c FROM master.formula_stage_ipc_checks WHERE id = NEW.ipc_check_id;
  IF s.status IS DISTINCT FROM 'PENDING' OR s.order_id <> NEW.order_id OR s.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'RECORD_LOCKED: IPC results are entered when the stage is signed' USING ERRCODE = 'P0001';
  END IF;
  IF c.formula_stage_id IS DISTINCT FROM s.formula_stage_id
     OR (NEW.name, NEW.unit, NEW.lower_limit, NEW.upper_limit) IS DISTINCT FROM (c.name, c.unit, c.lower_limit, c.upper_limit) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an IPC result answers a check of its stage, with the check''s limits' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_ipc_results BEFORE INSERT ON prod.ipc_results
  FOR EACH ROW EXECUTE FUNCTION prod.guard_ipc_results();

-- The deviation is named only when the stage is signed, and never changes after.
CREATE FUNCTION prod.guard_batch_stage_ipc_deviation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.ipc_deviation_id IS DISTINCT FROM OLD.ipc_deviation_id AND NOT (OLD.status = 'PENDING' AND NEW.status = 'SIGNED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the IPC deviation of a stage is named when it is signed' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_batch_stage_ipc_deviation BEFORE UPDATE OF ipc_deviation_id, status ON prod.batch_stages
  FOR EACH ROW EXECUTE FUNCTION prod.guard_batch_stage_ipc_deviation();

-- At commit, for a stage just signed: one result per check of its formula stage; any result outside its limits needs
-- the stage to name an OPEN deviation of its batch.
CREATE FUNCTION prod.check_stage_ipc_results() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s       RECORD;
  missing INTEGER;
  outside INTEGER;
  d       RECORD;
BEGIN
  SELECT id, order_id, formula_stage_id, status, stage_no, ipc_deviation_id INTO s FROM prod.batch_stages WHERE id = NEW.id;
  IF s.status <> 'SIGNED' THEN
    RETURN NULL;
  END IF;
  SELECT count(*) INTO missing FROM master.formula_stage_ipc_checks c
   WHERE c.formula_stage_id = s.formula_stage_id
     AND NOT EXISTS (SELECT 1 FROM prod.ipc_results r WHERE r.batch_stage_id = s.id AND r.ipc_check_id = c.id);
  IF missing > 0 THEN
    RAISE EXCEPTION 'IPC_RESULTS_INCOMPLETE: stage % is signed with a result for every IPC check (% missing)', s.stage_no, missing USING ERRCODE = 'P0001';
  END IF;
  SELECT count(*) INTO outside FROM prod.ipc_results WHERE batch_stage_id = s.id AND NOT within_limits;
  IF outside > 0 THEN
    IF s.ipc_deviation_id IS NULL THEN
      RAISE EXCEPTION 'DEVIATION_REQUIRED: % IPC result(s) of stage % are outside their limits; name an OPEN deviation of the batch', outside, s.stage_no
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF s.ipc_deviation_id IS NOT NULL THEN
    SELECT order_id, status, doc_no INTO d FROM qa.deviations WHERE id = s.ipc_deviation_id;
    IF d.order_id IS DISTINCT FROM s.order_id OR d.status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'DEVIATION_NOT_OPEN: deviation % is not an OPEN deviation of this batch', coalesce(d.doc_no, s.ipc_deviation_id::text)
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER check_stage_ipc_results AFTER UPDATE OF status ON prod.batch_stages
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION prod.check_stage_ipc_results();
