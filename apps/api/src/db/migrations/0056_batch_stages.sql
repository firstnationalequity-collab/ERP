-- 0056 · M6 task 4 · Routing on the formula version, batch stages signed in order with IPC notes, line clearance
-- (doer + IPQA checker), resource hours per production line (architecture §7.7 "stages follow the formula's routing
-- and cannot be signed out of order"; owner Q18 checker steps; decisions 2026-12-01 M6 plan defaults).
-- Owner 2026-12-01: a batch signs no stage (and records no output, task 5) while any of its issues is unverified
-- (DISPENSING_NOT_VERIFIED) — prod.assert_dispensing_verified().
--
--   master.production_lines: rooms / lines a stage runs on (Production Manager, master.production_line.manage).
--     Cost rates per line come with task 6.
--   master.master_formula_stages: the routing of a formula version (stage 1..n, name, instructions, whether a line
--     clearance and IPC notes are required). Edited while the formula is DRAFT, approved with it, copied to new versions.
--   prod.batch_stages: copied from the formula's routing at release (PENDING). Signed in stage order by one person
--     holding prod.stage.sign (e-signature PERFORMED) with the production line, machine and labour hours (the batch's
--     resource hours) and the IPC notes: PENDING → SIGNED. Only an IN_PROCESS batch signs stages.
--   prod.line_clearances: before a stage that requires it, Production clears the line and signs (prod.stage.sign,
--     PERFORMED): CLEARED. IPQA (qa.line_clearance.verify, QA Officer) checks it, a different user, e-signature
--     REVIEWED: VERIFIED, or REJECTED with a reason (then a new clearance is recorded). The stage is signed on the
--     verified line only.

-- ---------------------------------------------------------------- production lines

CREATE TABLE master.production_lines (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id  BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  code        TEXT        NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
  name        TEXT        NOT NULL CHECK (length(trim(name)) > 0),
  notes       TEXT        CHECK (notes IS NULL OR length(notes) <= 500),
  is_active   BOOLEAN     NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, code)
);
SELECT core.master_table('master.production_lines');

-- ---------------------------------------------------------------- routing on the formula version

CREATE TABLE master.master_formula_stages (
  id                       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id               BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  formula_id               BIGINT      NOT NULL REFERENCES master.master_formulas (id) ON DELETE RESTRICT,
  stage_no                 INTEGER     NOT NULL CHECK (stage_no >= 1),
  name                     TEXT        NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 100),
  instructions             TEXT        CHECK (instructions IS NULL OR length(instructions) <= 2000),
  line_clearance_required  BOOLEAN     NOT NULL DEFAULT true,
  ipc_required             BOOLEAN     NOT NULL DEFAULT false,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by               BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by               BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (formula_id, stage_no)
);
SELECT core.enable_audit('master.master_formula_stages');
SELECT core.enable_touch('master.master_formula_stages');

-- The routing changes only while its formula is DRAFT (like the lines, 0008).
CREATE FUNCTION master.guard_formula_stages() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  fid BIGINT;
  st TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN fid := OLD.formula_id; ELSE fid := NEW.formula_id; END IF;
  SELECT status INTO st FROM master.master_formulas WHERE id = fid;
  IF st IS DISTINCT FROM 'DRAFT' OR (TG_OP = 'UPDATE' AND OLD.formula_id <> NEW.formula_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the stages of a % master formula cannot change; create a new version', COALESCE(st, 'missing')
      USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_formula_stages BEFORE INSERT OR UPDATE OR DELETE ON master.master_formula_stages
  FOR EACH ROW EXECUTE FUNCTION master.guard_formula_stages();

-- ---------------------------------------------------------------- batch stages

CREATE TABLE prod.batch_stages (
  id                       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id               BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id                 BIGINT        NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  formula_stage_id         BIGINT        NOT NULL REFERENCES master.master_formula_stages (id) ON DELETE RESTRICT,
  stage_no                 INTEGER       NOT NULL CHECK (stage_no >= 1),
  name                     TEXT          NOT NULL,
  line_clearance_required  BOOLEAN       NOT NULL,
  ipc_required             BOOLEAN       NOT NULL,
  status                   TEXT          NOT NULL CHECK (status IN ('PENDING', 'SIGNED')),
  production_line_id       BIGINT        REFERENCES master.production_lines (id) ON DELETE RESTRICT,
  machine_hours            NUMERIC(18,4) CHECK (machine_hours >= 0),
  labour_hours             NUMERIC(18,4) CHECK (labour_hours >= 0),
  ipc_notes                TEXT          CHECK (ipc_notes IS NULL OR length(trim(ipc_notes)) BETWEEN 1 AND 4000),
  signed_by                BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  signed_at                TIMESTAMPTZ,
  sign_esign_id            BIGINT        REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by               BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at               TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by               BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (order_id, stage_no),
  -- A signed stage carries its signature, line and hours; a pending one none of them.
  CHECK ((status = 'SIGNED') = (signed_by IS NOT NULL AND signed_at IS NOT NULL AND sign_esign_id IS NOT NULL
                                AND production_line_id IS NOT NULL AND machine_hours IS NOT NULL AND labour_hours IS NOT NULL)),
  CHECK (status = 'SIGNED' OR (signed_by IS NULL AND sign_esign_id IS NULL AND production_line_id IS NULL
                               AND machine_hours IS NULL AND labour_hours IS NULL AND ipc_notes IS NULL)),
  CHECK (status <> 'SIGNED' OR NOT ipc_required OR ipc_notes IS NOT NULL)
);
CREATE INDEX batch_stages_line_idx ON prod.batch_stages (production_line_id);
SELECT core.enable_audit('prod.batch_stages');
SELECT core.enable_touch('prod.batch_stages');
SELECT core.forbid_delete('prod.batch_stages');
SELECT core.require_transition('prod.batch_stages');

-- Owner 2026-12-01: nothing is signed on a batch while any material issue of it waits for its dispensing checker.
-- Task 5 (output / yield) calls this too.
CREATE FUNCTION prod.assert_dispensing_verified(p_order BIGINT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM prod.material_issues WHERE order_id = p_order AND kind = 'ISSUE' AND status = 'ISSUED';
  IF n > 0 THEN
    RAISE EXCEPTION 'DISPENSING_NOT_VERIFIED: % material issue(s) of this batch wait for the dispensing checker', n USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION prod.guard_batch_stages() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  fs RECORD;
  earlier INTEGER;
BEGIN
  SELECT status, formula_id, company_id, batch_no INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF TG_OP = 'INSERT' THEN
    -- Copied at release, from the batch's own formula, unsigned.
    IF o.status <> 'PLANNED' THEN
      RAISE EXCEPTION 'RECORD_LOCKED: batch % is %; its stages are copied from the routing at release', o.batch_no, o.status USING ERRCODE = 'P0001';
    END IF;
    SELECT formula_id, stage_no, name, line_clearance_required, ipc_required INTO fs
      FROM master.master_formula_stages WHERE id = NEW.formula_stage_id;
    IF fs.formula_id IS DISTINCT FROM o.formula_id OR NEW.company_id IS DISTINCT FROM o.company_id
       OR (NEW.stage_no, NEW.name, NEW.line_clearance_required, NEW.ipc_required)
          IS DISTINCT FROM (fs.stage_no, fs.name, fs.line_clearance_required, fs.ipc_required) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a batch stage copies a stage of the batch''s formula' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a batch stage starts PENDING' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE: only the signature, once.
  IF (NEW.order_id, NEW.formula_stage_id, NEW.stage_no, NEW.name, NEW.line_clearance_required, NEW.ipc_required, NEW.company_id, NEW.created_by)
     IS DISTINCT FROM
     (OLD.order_id, OLD.formula_stage_id, OLD.stage_no, OLD.name, OLD.line_clearance_required, OLD.ipc_required, OLD.company_id, OLD.created_by) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a batch stage keeps its routing' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'SIGNED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: stage % of batch % is signed and never changes', OLD.stage_no, o.batch_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'SIGNED' THEN
    IF o.status <> 'IN_PROCESS' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: batch % is %; stages are signed while it is IN_PROCESS', o.batch_no, o.status USING ERRCODE = 'P0001';
    END IF;
    SELECT min(stage_no) INTO earlier FROM prod.batch_stages
     WHERE order_id = NEW.order_id AND stage_no < NEW.stage_no AND status <> 'SIGNED';
    IF earlier IS NOT NULL THEN
      RAISE EXCEPTION 'STAGE_OUT_OF_ORDER: sign stage % first', earlier USING ERRCODE = 'P0001';
    END IF;
    IF NEW.line_clearance_required AND NOT EXISTS (
         SELECT 1 FROM prod.line_clearances c
          WHERE c.batch_stage_id = NEW.id AND c.status = 'VERIFIED' AND c.production_line_id = NEW.production_line_id) THEN
      RAISE EXCEPTION 'LINE_CLEARANCE_NOT_VERIFIED: stage % needs a line clearance verified by IPQA on the line it runs on', NEW.stage_no
        USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM master.production_lines l WHERE l.id = NEW.production_line_id AND l.is_active AND l.company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the production line is not active' USING ERRCODE = 'P0001';
    END IF;
    PERFORM prod.assert_dispensing_verified(NEW.order_id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_batch_stages BEFORE INSERT OR UPDATE ON prod.batch_stages
  FOR EACH ROW EXECUTE FUNCTION prod.guard_batch_stages();

-- A batch is released with its routing: at least one stage, every formula stage copied.
CREATE FUNCTION prod.guard_order_routing() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n_formula INTEGER;
  n_batch INTEGER;
BEGIN
  IF OLD.status = 'PLANNED' AND NEW.status = 'RELEASED' THEN
    SELECT count(*) INTO n_formula FROM master.master_formula_stages WHERE formula_id = NEW.formula_id;
    SELECT count(*) INTO n_batch FROM prod.batch_stages WHERE order_id = NEW.id;
    IF n_formula = 0 THEN
      RAISE EXCEPTION 'ROUTING_REQUIRED: the master formula of batch % has no stages; approve a version with its routing', NEW.batch_no
        USING ERRCODE = 'P0001';
    END IF;
    IF n_batch <> n_formula THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: batch % must copy every stage of its formula at release', NEW.batch_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
-- Named to fire after guard_production_order_release (0054): triggers fire in name order.
CREATE TRIGGER guard_production_order_routing BEFORE UPDATE OF status ON prod.production_orders
  FOR EACH ROW EXECUTE FUNCTION prod.guard_order_routing();

-- ---------------------------------------------------------------- line clearance (doer + IPQA checker)

CREATE TABLE prod.line_clearances (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id          BIGINT      NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  order_id            BIGINT      NOT NULL REFERENCES prod.production_orders (id) ON DELETE RESTRICT,
  batch_stage_id      BIGINT      NOT NULL REFERENCES prod.batch_stages (id) ON DELETE RESTRICT,
  production_line_id  BIGINT      NOT NULL REFERENCES master.production_lines (id) ON DELETE RESTRICT,
  notes               TEXT        CHECK (notes IS NULL OR length(notes) <= 1000),
  doer_esign_id       BIGINT      NOT NULL REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  status              TEXT        NOT NULL CHECK (status IN ('CLEARED', 'VERIFIED', 'REJECTED')),
  checked_by          BIGINT      REFERENCES core.users (id) ON DELETE RESTRICT,
  checked_at          TIMESTAMPTZ,
  check_esign_id      BIGINT      REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  reject_reason       TEXT        CHECK (reject_reason IS NULL OR length(trim(reject_reason)) BETWEEN 3 AND 500),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by          BIGINT      NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  CHECK ((status = 'CLEARED') = (checked_by IS NULL)),
  CHECK (status = 'CLEARED' OR (checked_at IS NOT NULL AND check_esign_id IS NOT NULL)),
  CHECK ((status = 'REJECTED') = (reject_reason IS NOT NULL)),
  CHECK (checked_by IS NULL OR checked_by <> created_by)
);
-- One open clearance per stage: a rejected one is followed by a new one.
CREATE UNIQUE INDEX line_clearances_open_uq ON prod.line_clearances (batch_stage_id) WHERE status IN ('CLEARED', 'VERIFIED');
CREATE INDEX line_clearances_order_idx ON prod.line_clearances (order_id, id);
CREATE INDEX line_clearances_line_idx ON prod.line_clearances (production_line_id);
SELECT core.enable_audit('prod.line_clearances');
SELECT core.enable_touch('prod.line_clearances');
SELECT core.forbid_delete('prod.line_clearances');
SELECT core.require_transition('prod.line_clearances');

CREATE FUNCTION prod.guard_line_clearances() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  o RECORD;
  s RECORD;
  earlier INTEGER;
BEGIN
  SELECT order_id, stage_no, status, line_clearance_required, company_id INTO s FROM prod.batch_stages WHERE id = NEW.batch_stage_id;
  SELECT status, batch_no INTO o FROM prod.production_orders WHERE id = NEW.order_id;
  IF TG_OP = 'INSERT' THEN
    IF s.order_id IS DISTINCT FROM NEW.order_id OR s.company_id IS DISTINCT FROM NEW.company_id THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the stage is not this batch''s' USING ERRCODE = 'P0001';
    END IF;
    IF o.status NOT IN ('RELEASED', 'IN_PROCESS') THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: batch % is %; lines are cleared for a RELEASED or IN_PROCESS batch', o.batch_no, o.status USING ERRCODE = 'P0001';
    END IF;
    IF NOT s.line_clearance_required OR s.status <> 'PENDING' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: stage % needs no line clearance now', s.stage_no USING ERRCODE = 'P0001';
    END IF;
    SELECT min(stage_no) INTO earlier FROM prod.batch_stages
     WHERE order_id = NEW.order_id AND stage_no < s.stage_no AND status <> 'SIGNED';
    IF earlier IS NOT NULL THEN
      RAISE EXCEPTION 'STAGE_OUT_OF_ORDER: sign stage % before clearing the line for stage %', earlier, s.stage_no USING ERRCODE = 'P0001';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM master.production_lines l WHERE l.id = NEW.production_line_id AND l.is_active AND l.company_id = NEW.company_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the production line is not active' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status <> 'CLEARED' THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a line clearance starts CLEARED' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.order_id, NEW.batch_stage_id, NEW.production_line_id, NEW.notes, NEW.doer_esign_id, NEW.created_by, NEW.company_id)
     IS DISTINCT FROM
     (OLD.order_id, OLD.batch_stage_id, OLD.production_line_id, OLD.notes, OLD.doer_esign_id, OLD.created_by, OLD.company_id) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a line clearance is never changed; only its check is recorded' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'CLEARED' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: this line clearance is already %', OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.checked_by IS NOT NULL AND NEW.checked_by = NEW.created_by THEN
    RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: the person who cleared the line does not check it' USING ERRCODE = 'P0001';
  END IF;
  IF s.status <> 'PENDING' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: stage % is already signed', s.stage_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_line_clearances BEFORE INSERT OR UPDATE ON prod.line_clearances
  FOR EACH ROW EXECUTE FUNCTION prod.guard_line_clearances();

-- A line with an open clearance on a stage not yet signed is in use (0021 style).
CREATE FUNCTION master.guard_production_line_deactivation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.is_active AND NOT NEW.is_active AND EXISTS (
       SELECT 1 FROM prod.line_clearances c JOIN prod.batch_stages s ON s.id = c.batch_stage_id
        WHERE c.production_line_id = NEW.id AND c.status IN ('CLEARED', 'VERIFIED') AND s.status = 'PENDING') THEN
    RAISE EXCEPTION 'IN_USE: line % is cleared for a stage not yet signed; sign or finish it first', NEW.code USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_production_line_deactivation BEFORE UPDATE OF is_active ON master.production_lines
  FOR EACH ROW EXECUTE FUNCTION master.guard_production_line_deactivation();
