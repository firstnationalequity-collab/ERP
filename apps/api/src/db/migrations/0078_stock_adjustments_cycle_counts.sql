-- 0078_stock_adjustments_cycle_counts (core enhancement 4; owner 2026-12-03: INV-04 stock adjustments with reason
-- codes and value-based approval, INV-05 cycle counting).
--
-- Stock adjustment: the Warehouse Manager (inv.adjustment.request) drafts lines (lot, location, IN / OUT, quantity)
-- under one reason code and submits it; the approval matrix STOCK_ADJUSTMENT measures the absolute PKR value of the
-- lines at the lots' unit cost (toll stock 0). The last approver (inv.adjustment.approve, never the requester) posts it
-- in the same transaction: one ADJUSTMENT_IN / ADJUSTMENT_OUT movement per line and the STOCK_ADJUSTMENT journal.
-- A rejection returns it to DRAFT. A posted adjustment never changes; a correction is a new adjustment.
--
-- Cycle count: a count sheet for one location and / or one ABC class (A / B / C by own-stock value, computed when the
-- sheet is made) lists every lot balance with stock. Counters (inv.movement.post) enter quantities blind; at submit
-- the system quantity of each line is read and the variance fixed (COUNTED). With no variance the count CLOSES;
-- otherwise the Warehouse Manager proposes a COUNT_VARIANCE adjustment from it (ADJUSTMENT_PROPOSED), which closes
-- the count when it is posted. Nobody who counted approves the adjustment.

CREATE TABLE inv.cycle_counts (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no       TEXT          NOT NULL CHECK (length(trim(doc_no)) BETWEEN 1 AND 40),
  location_id  BIGINT        REFERENCES master.locations (id) ON DELETE RESTRICT,
  abc_class    TEXT          CHECK (abc_class IN ('A', 'B', 'C')),
  notes        TEXT          CHECK (notes IS NULL OR length(notes) <= 500),
  status       TEXT          NOT NULL CHECK (status IN ('OPEN', 'COUNTED', 'ADJUSTMENT_PROPOSED', 'CLOSED', 'CANCELLED')),
  counted_by   BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  counted_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  CHECK (status IN ('OPEN', 'CANCELLED') OR (counted_by IS NOT NULL AND counted_at IS NOT NULL))
);
SELECT core.enable_audit('inv.cycle_counts');
SELECT core.enable_touch('inv.cycle_counts');
SELECT core.forbid_delete('inv.cycle_counts');
SELECT core.require_transition('inv.cycle_counts');

CREATE TABLE inv.cycle_count_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id   BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  count_id     BIGINT        NOT NULL REFERENCES inv.cycle_counts (id) ON DELETE RESTRICT,
  line_no      INTEGER       NOT NULL CHECK (line_no > 0),
  lot_id       BIGINT        NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  location_id  BIGINT        NOT NULL REFERENCES master.locations (id) ON DELETE RESTRICT,
  abc_class    TEXT          NOT NULL CHECK (abc_class IN ('A', 'B', 'C')),
  sheet_qty    NUMERIC(18,4) NOT NULL CHECK (sheet_qty >= 0),   -- on the books when the sheet was made
  counted_qty  NUMERIC(18,4) CHECK (counted_qty >= 0),           -- entered by the counter
  system_qty   NUMERIC(18,4) CHECK (system_qty >= 0),            -- on the books when the count was submitted
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by   BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (count_id, line_no),
  UNIQUE (count_id, lot_id, location_id)
);
CREATE INDEX cycle_count_lines_lot_idx ON inv.cycle_count_lines (lot_id);
SELECT core.enable_audit('inv.cycle_count_lines');
SELECT core.enable_touch('inv.cycle_count_lines');
SELECT core.forbid_delete('inv.cycle_count_lines');

CREATE TABLE inv.stock_adjustments (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id      BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  doc_no          TEXT          NOT NULL CHECK (length(trim(doc_no)) BETWEEN 1 AND 40),
  adjustment_date DATE          NOT NULL,
  reason_code     TEXT          NOT NULL CHECK (reason_code IN ('COUNT_VARIANCE', 'DAMAGED', 'SPILLAGE', 'LOSS_THEFT', 'FOUND_STOCK', 'DATA_CORRECTION', 'OTHER')),
  notes           TEXT          CHECK (notes IS NULL OR length(notes) <= 500),
  cycle_count_id  BIGINT        REFERENCES inv.cycle_counts (id) ON DELETE RESTRICT,
  value_pkr       NUMERIC(18,2) CHECK (value_pkr >= 0),  -- absolute value measured for the approval, at submit
  status          TEXT          NOT NULL CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'POSTED', 'CANCELLED')),
  submitted_by    BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  submitted_at    TIMESTAMPTZ,
  posted_by       BIGINT        REFERENCES core.users (id) ON DELETE RESTRICT,
  posted_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by      BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (company_id, doc_no),
  -- COUNT_VARIANCE comes only from a cycle count, and a count proposes only COUNT_VARIANCE.
  CHECK ((reason_code = 'COUNT_VARIANCE') = (cycle_count_id IS NOT NULL)),
  CHECK (status NOT IN ('PENDING_APPROVAL', 'POSTED') OR (submitted_by IS NOT NULL AND submitted_at IS NOT NULL AND value_pkr IS NOT NULL)),
  CHECK ((status = 'POSTED') = (posted_by IS NOT NULL AND posted_at IS NOT NULL))
);
CREATE UNIQUE INDEX stock_adjustments_count_uq ON inv.stock_adjustments (cycle_count_id) WHERE cycle_count_id IS NOT NULL AND status <> 'CANCELLED';
SELECT core.enable_audit('inv.stock_adjustments');
SELECT core.enable_touch('inv.stock_adjustments');
SELECT core.forbid_delete('inv.stock_adjustments');
SELECT core.require_transition('inv.stock_adjustments');

CREATE TABLE inv.stock_adjustment_lines (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id     BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  adjustment_id  BIGINT        NOT NULL REFERENCES inv.stock_adjustments (id) ON DELETE RESTRICT,
  line_no        INTEGER       NOT NULL CHECK (line_no > 0),
  lot_id         BIGINT        NOT NULL REFERENCES inv.lots (id) ON DELETE RESTRICT,
  location_id    BIGINT        NOT NULL REFERENCES master.locations (id) ON DELETE RESTRICT,
  direction      TEXT          NOT NULL CHECK (direction IN ('IN', 'OUT')),
  qty            NUMERIC(18,4) NOT NULL CHECK (qty > 0),
  movement_id    BIGINT        UNIQUE REFERENCES inv.stock_movements (id) ON DELETE RESTRICT,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by     BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by     BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  UNIQUE (adjustment_id, line_no),
  UNIQUE (adjustment_id, lot_id, location_id)
);
CREATE INDEX stock_adjustment_lines_lot_idx ON inv.stock_adjustment_lines (lot_id);
SELECT core.enable_audit('inv.stock_adjustment_lines');
SELECT core.enable_touch('inv.stock_adjustment_lines');

-- ---------------------------------------------------------------- guards

CREATE FUNCTION inv.guard_stock_adjustments() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  appr_id BIGINT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DRAFT' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a stock adjustment starts as DRAFT' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('POSTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: stock adjustment % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.cycle_count_id IS DISTINCT FROM OLD.cycle_count_id OR NEW.doc_no <> OLD.doc_no THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: an adjustment keeps its number and its cycle count' USING ERRCODE = 'P0001';
  END IF;
  -- After DRAFT only the status and its stamps change (a rejection returns it to DRAFT).
  IF OLD.status <> 'DRAFT'
     AND (NEW.adjustment_date, NEW.reason_code, NEW.notes, NEW.value_pkr) IS DISTINCT FROM (OLD.adjustment_date, OLD.reason_code, OLD.notes, OLD.value_pkr) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: adjustment % is %; what it adjusts no longer changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'PENDING_APPROVAL' AND OLD.status = 'DRAFT'
     AND NOT EXISTS (SELECT 1 FROM inv.stock_adjustment_lines WHERE adjustment_id = NEW.id) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % has no lines', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'POSTED' THEN
    IF OLD.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: adjustment % is posted from PENDING_APPROVAL', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    SELECT a.id INTO appr_id FROM core.approvals a
     WHERE a.doc_table = 'inv.stock_adjustments' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
     ORDER BY a.id DESC LIMIT 1;
    IF appr_id IS NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % is posted once the approval matrix approved it', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    -- Rule 9: the requester, the submitter and (for a count) the counter approve no step.
    IF EXISTS (SELECT 1 FROM core.approval_steps s WHERE s.approval_id = appr_id
                AND s.acted_by IN (NEW.created_by, NEW.submitted_by,
                                   coalesce((SELECT c.counted_by FROM inv.cycle_counts c WHERE c.id = NEW.cycle_count_id), 0))) THEN
      RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: whoever requests, submits or counted adjustment % approves no step of it', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF NEW.posted_by NOT IN (SELECT s.acted_by FROM core.approval_steps s WHERE s.approval_id = appr_id) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: adjustment % is posted by its last approver', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM inv.stock_adjustment_lines l WHERE l.adjustment_id = NEW.id AND l.movement_id IS NULL) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: every line of adjustment % is posted to the stock ledger', NEW.doc_no USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_stock_adjustments BEFORE INSERT OR UPDATE ON inv.stock_adjustments
  FOR EACH ROW EXECUTE FUNCTION inv.guard_stock_adjustments();

CREATE FUNCTION inv.guard_stock_adjustment_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a  RECORD;
  m  RECORD;
  r  inv.stock_adjustment_lines;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT id, status, reason_code, company_id INTO a FROM inv.stock_adjustments WHERE id = r.adjustment_id;
  IF TG_OP = 'UPDATE' AND NEW.adjustment_id <> OLD.adjustment_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a line stays on its adjustment' USING ERRCODE = 'P0001';
  END IF;
  -- Posting: the line's movement is written once, while the adjustment waits for its posting.
  IF TG_OP = 'UPDATE' AND OLD.movement_id IS NULL AND NEW.movement_id IS NOT NULL
     AND (NEW.lot_id, NEW.location_id, NEW.direction, NEW.qty, NEW.line_no) IS NOT DISTINCT FROM (OLD.lot_id, OLD.location_id, OLD.direction, OLD.qty, OLD.line_no) THEN
    IF a.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: an adjustment line is posted while its adjustment is approved' USING ERRCODE = 'P0001';
    END IF;
    SELECT movement_type, lot_id, from_location_id, to_location_id, qty, ref_doc_type, ref_doc_id, reason_code, reversal_of
      INTO m FROM inv.stock_movements WHERE id = NEW.movement_id;
    IF m.ref_doc_type IS DISTINCT FROM 'STOCK_ADJUSTMENT' OR m.ref_doc_id IS DISTINCT FROM NEW.adjustment_id
       OR m.lot_id <> NEW.lot_id OR m.reversal_of IS NOT NULL OR m.reason_code IS DISTINCT FROM a.reason_code
       OR (NEW.direction = 'IN'  AND (m.movement_type <> 'ADJUSTMENT_IN'  OR m.to_location_id   IS DISTINCT FROM NEW.location_id OR m.qty <> NEW.qty))
       OR (NEW.direction = 'OUT' AND (m.movement_type <> 'ADJUSTMENT_OUT' OR m.from_location_id IS DISTINCT FROM NEW.location_id OR m.qty <> -NEW.qty)) THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: the movement does not post this adjustment line' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF a.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'RECORD_LOCKED: the lines of a % adjustment do not change', a.status USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.movement_id IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a draft line has no movement' USING ERRCODE = 'P0001';
  END IF;
  IF a.reason_code IN ('DAMAGED', 'SPILLAGE', 'LOSS_THEFT') AND NEW.direction <> 'OUT' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a % adjustment only takes stock out', a.reason_code USING ERRCODE = 'P0001';
  END IF;
  IF a.reason_code = 'FOUND_STOCK' AND NEW.direction <> 'IN' THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a FOUND_STOCK adjustment only brings stock in' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_stock_adjustment_lines BEFORE INSERT OR UPDATE OR DELETE ON inv.stock_adjustment_lines
  FOR EACH ROW EXECUTE FUNCTION inv.guard_stock_adjustment_lines();

CREATE FUNCTION inv.guard_cycle_counts() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'OPEN' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: a cycle count starts OPEN' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('CLOSED', 'CANCELLED') THEN
    RAISE EXCEPTION 'RECORD_LOCKED: cycle count % is % and never changes', OLD.doc_no, OLD.status USING ERRCODE = 'P0001';
  END IF;
  IF (NEW.doc_no, NEW.location_id, NEW.abc_class) IS DISTINCT FROM (OLD.doc_no, OLD.location_id, OLD.abc_class) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: a count sheet keeps its number, location and class' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'OPEN' AND NEW.status = 'COUNTED'
     AND EXISTS (SELECT 1 FROM inv.cycle_count_lines WHERE count_id = NEW.id AND (counted_qty IS NULL OR system_qty IS NULL)) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: every line of count % is counted before it is submitted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'ADJUSTMENT_PROPOSED' AND NOT EXISTS (
       SELECT 1 FROM inv.stock_adjustments a WHERE a.cycle_count_id = NEW.id AND a.status IN ('DRAFT', 'PENDING_APPROVAL')) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % has no open adjustment proposal', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status = 'COUNTED'
     AND EXISTS (SELECT 1 FROM inv.cycle_count_lines WHERE count_id = NEW.id AND counted_qty <> system_qty) THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % has variances; it closes when their adjustment is posted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  IF NEW.status = 'CLOSED' AND OLD.status = 'ADJUSTMENT_PROPOSED' AND NOT EXISTS (
       SELECT 1 FROM inv.stock_adjustments a WHERE a.cycle_count_id = NEW.id AND a.status = 'POSTED') THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: count % closes when its adjustment is posted', NEW.doc_no USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_cycle_counts BEFORE INSERT OR UPDATE ON inv.cycle_counts
  FOR EACH ROW EXECUTE FUNCTION inv.guard_cycle_counts();

CREATE FUNCTION inv.guard_cycle_count_lines() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st TEXT;
BEGIN
  SELECT status INTO st FROM inv.cycle_counts WHERE id = NEW.count_id;
  IF TG_OP = 'INSERT' THEN
    IF st <> 'OPEN' OR NEW.counted_qty IS NOT NULL OR NEW.system_qty IS NOT NULL THEN
      RAISE EXCEPTION 'VALIDATION_FAILED: a count line is listed on an OPEN sheet, uncounted' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.count_id, NEW.line_no, NEW.lot_id, NEW.location_id, NEW.abc_class, NEW.sheet_qty)
     IS DISTINCT FROM (OLD.count_id, OLD.line_no, OLD.lot_id, OLD.location_id, OLD.abc_class, OLD.sheet_qty) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: a count line keeps its lot, location and sheet quantity' USING ERRCODE = 'P0001';
  END IF;
  IF st <> 'OPEN' AND (NEW.counted_qty, NEW.system_qty) IS DISTINCT FROM (OLD.counted_qty, OLD.system_qty) THEN
    RAISE EXCEPTION 'RECORD_LOCKED: count lines change only while the sheet is OPEN' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_cycle_count_lines BEFORE INSERT OR UPDATE ON inv.cycle_count_lines
  FOR EACH ROW EXECUTE FUNCTION inv.guard_cycle_count_lines();
