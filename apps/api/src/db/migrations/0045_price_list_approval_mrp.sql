-- 0045 · M5 task 2b · Price lists need approval; the DRAP-notified MRP caps every PKR price.
-- (owner request 30-11-2026; details are agent defaults, PENDING OWNER: docs/decisions.md,
--  docs/verification-list.md Sales / Finance / Regulatory.)
--
-- 1. Price list status: DRAFT (editable) → PENDING_APPROVAL (submit; PRICE_LIST approval, Sales Manager step)
--    → ACTIVE (approved). A rejected approval returns the list to DRAFT. Only ACTIVE lists price anything
--    (master.price_on in the service), and only ACTIVE lists take part in price_lists_no_overlap.
--    Approved = locked: an ACTIVE list's customer, currency, first day and lines never change; its name and last
--    day may (0044 rules for lists in force still apply). A PENDING_APPROVAL list changes nothing until decided.
--    Whoever created or submitted the list cannot approve it (approval engine + this guard).
--    A copy ("New prices", supersedes_id) starts DRAFT; the list it replaces is ended the day before the copy's
--    first day only when the copy is approved, so prices never have a gap while the copy waits.
--    Lists that existed before 0045 were active under 0044 and become ACTIVE.
-- 2. master.product_mrps: the MRP per pack (a unit) of a product from a day; insert-only history; every row is
--    countersigned by a holder of qa.product.countersign other than the recorder (e-signature APPROVED on the
--    product, subject naming the MRP). Not backdated, except the first MRP of a product (capturing the MRP
--    already notified). Several rows on one day: the last recorded wins (a correction).
-- 3. master.mrp_ceiling(item, unit, from, to): the lowest MRP in effect on any day of [from, to], in that unit
--    (UoM conversions, item-specific first). NULL = no MRP on any of those days (the service warns, never blocks).
--    A PKR price list line may not be above the ceiling of its list's days: checked on every line change, on
--    submit / approval, and when an approved list's days change (PRICE_ABOVE_MRP).

-- ---------------------------------------------------------------- 1. price list status
ALTER TABLE master.price_lists
  ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'ACTIVE')),
  ADD COLUMN submitted_by BIGINT REFERENCES core.users (id) ON DELETE RESTRICT,
  ADD COLUMN supersedes_id BIGINT REFERENCES master.price_lists (id) ON DELETE RESTRICT,
  ADD CONSTRAINT price_lists_supersedes_other CHECK (supersedes_id IS DISTINCT FROM id);
ALTER TABLE master.price_lists ALTER COLUMN status DROP DEFAULT;
SELECT core.require_transition('master.price_lists');

ALTER TABLE master.price_lists DROP CONSTRAINT price_lists_no_overlap;
ALTER TABLE master.price_lists ADD CONSTRAINT price_lists_no_overlap EXCLUDE USING gist (
  company_id WITH =,
  (COALESCE(customer_id, 0)) WITH =,
  currency WITH =,
  daterange(valid_from, valid_to, '[]') WITH &&
) WHERE (is_active AND status = 'ACTIVE');

-- ---------------------------------------------------------------- 2. MRP history
CREATE TABLE master.product_mrps (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id           BIGINT        NOT NULL DEFAULT core.current_company_id() REFERENCES core.companies (id) ON DELETE RESTRICT,
  product_id           BIGINT        NOT NULL REFERENCES master.products (id) ON DELETE RESTRICT,
  uom_id               BIGINT        NOT NULL REFERENCES master.uoms (id) ON DELETE RESTRICT,  -- the pack the MRP is for
  mrp                  NUMERIC(18,2) NOT NULL CHECK (mrp > 0),                                 -- PKR per pack
  effective_from       DATE          NOT NULL,
  notification_ref     TEXT          NOT NULL CHECK (length(trim(notification_ref)) BETWEEN 1 AND 100),
  reason               TEXT          NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  countersign_esign_id BIGINT        NOT NULL UNIQUE REFERENCES core.e_signatures (id) ON DELETE RESTRICT,
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_by           BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT,
  updated_at           TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_by           BIGINT        NOT NULL DEFAULT core.current_user_id() REFERENCES core.users (id) ON DELETE RESTRICT
);
CREATE INDEX product_mrps_product_idx ON master.product_mrps (product_id, effective_from, id);
SELECT core.enable_audit('master.product_mrps');
SELECT core.forbid_delete('master.product_mrps');

-- The countersign subject: binds the signature to the product, pack, amount and day (TS: mrpSubject()).
CREATE FUNCTION master.mrp_subject(p_product BIGINT, p_uom BIGINT, p_mrp NUMERIC, p_from DATE) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT format('MRP product %s unit %s PKR %s from %s', p_product, p_uom, round(p_mrp, 2)::text, to_char(p_from, 'YYYY-MM-DD'));
$$;

CREATE FUNCTION master.guard_product_mrp() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  prod RECORD;
  sig  RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'APPEND_ONLY: an MRP record is never changed; record a new one' USING ERRCODE = 'P0001';
  END IF;
  SELECT company_id INTO prod FROM master.products WHERE id = NEW.product_id;
  IF prod.company_id IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'VALIDATION_FAILED: the product is not in this company' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.created_by IS DISTINCT FROM core.current_user_id() OR NOT core.user_holds_key(NEW.created_by, 'master.product.manage') THEN
    RAISE EXCEPTION 'FORBIDDEN: an MRP is recorded by a holder of master.product.manage' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.effective_from < core.company_today()
     AND EXISTS (SELECT 1 FROM master.product_mrps m WHERE m.product_id = NEW.product_id) THEN
    RAISE EXCEPTION 'MRP_BACKDATED: a new MRP takes effect today or later; only the first MRP of a product may start earlier'
      USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO sig FROM core.e_signatures WHERE id = NEW.countersign_esign_id;
  IF sig.meaning IS DISTINCT FROM 'APPROVED'
     OR sig.tx_id IS DISTINCT FROM txid_current()
     OR sig.record_table IS DISTINCT FROM 'master.products'
     OR sig.record_id IS DISTINCT FROM NEW.product_id::text
     OR sig.subject IS DISTINCT FROM master.mrp_subject(NEW.product_id, NEW.uom_id, NEW.mrp, NEW.effective_from) THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: an MRP needs a countersign naming this product, pack, amount and day'
      USING ERRCODE = 'P0001';
  END IF;
  IF sig.user_id = NEW.created_by OR NOT core.user_holds_key(sig.user_id, 'qa.product.countersign') THEN
    RAISE EXCEPTION 'COUNTERSIGN_REQUIRED: the MRP countersign is by another person holding qa.product.countersign'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_product_mrp BEFORE INSERT OR UPDATE ON master.product_mrps
  FOR EACH ROW EXECUTE FUNCTION master.guard_product_mrp();

-- ---------------------------------------------------------------- 3. MRP ceiling
CREATE FUNCTION master.mrp_ceiling(p_item BIGINT, p_uom BIGINT, p_from DATE, p_to DATE) RETURNS NUMERIC
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r       RECORD;
  f       NUMERIC;
  v       NUMERIC;
  lowest  NUMERIC;
  company BIGINT;
BEGIN
  SELECT company_id INTO company FROM master.items WHERE id = p_item;
  FOR r IN
    SELECT DISTINCT ON (m.effective_from) m.effective_from, m.mrp, m.uom_id
      FROM master.product_mrps m
      JOIN master.products p ON p.id = m.product_id
     WHERE p.item_id = p_item
       AND (p_to IS NULL OR m.effective_from <= p_to)
       AND m.effective_from >= COALESCE(
             (SELECT max(m2.effective_from) FROM master.product_mrps m2 WHERE m2.product_id = m.product_id AND m2.effective_from <= p_from),
             '-infinity'::date)
     ORDER BY m.effective_from, m.id DESC
  LOOP
    IF r.uom_id = p_uom THEN
      v := r.mrp;
    ELSE
      -- 1 from-unit = factor × to-unit.
      SELECT c.factor INTO f FROM master.uom_conversions c
       WHERE c.company_id = company AND c.is_active AND c.from_uom_id = p_uom AND c.to_uom_id = r.uom_id
         AND (c.item_id = p_item OR c.item_id IS NULL)
       ORDER BY c.item_id IS NULL LIMIT 1;
      IF FOUND THEN
        v := r.mrp * f;
      ELSE
        SELECT c.factor INTO f FROM master.uom_conversions c
         WHERE c.company_id = company AND c.is_active AND c.from_uom_id = r.uom_id AND c.to_uom_id = p_uom
           AND (c.item_id = p_item OR c.item_id IS NULL)
         ORDER BY c.item_id IS NULL LIMIT 1;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'MRP_UNIT_NOT_CONVERTIBLE: the MRP from % is per another unit and no unit conversion links it to this unit',
            r.effective_from USING ERRCODE = 'P0001';
        END IF;
        v := r.mrp / f;
      END IF;
    END IF;
    lowest := LEAST(lowest, v);
  END LOOP;
  RETURN lowest;
END;
$$;

-- For reports and warnings: the ceiling, or convertible = false instead of raising MRP_UNIT_NOT_CONVERTIBLE.
CREATE FUNCTION master.mrp_ceiling_checked(p_item BIGINT, p_uom BIGINT, p_from DATE, p_to DATE, OUT ceiling NUMERIC, OUT convertible BOOLEAN)
LANGUAGE plpgsql STABLE AS $$
BEGIN
  ceiling := master.mrp_ceiling(p_item, p_uom, p_from, p_to);
  convertible := true;
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE 'MRP_UNIT_NOT_CONVERTIBLE:%' THEN
    RAISE;
  END IF;
  ceiling := NULL;
  convertible := false;
END;
$$;

-- Every active line of a PKR list is at or below the MRP ceiling of the list's days (passed in: a BEFORE trigger
-- still reads the old row).
CREATE FUNCTION master.assert_price_list_within_mrp(p_list BIGINT, p_code TEXT, p_currency TEXT, p_from DATE, p_to DATE) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  ln      RECORD;
  ceiling NUMERIC;
BEGIN
  IF p_currency <> 'PKR' THEN
    RETURN;
  END IF;
  FOR ln IN SELECT l.id, l.item_id, l.uom_id, l.unit_price FROM master.price_list_lines l WHERE l.price_list_id = p_list AND l.is_active LOOP
    ceiling := master.mrp_ceiling(ln.item_id, ln.uom_id, p_from, p_to);
    IF ceiling IS NOT NULL AND ln.unit_price > ceiling THEN
      RAISE EXCEPTION 'PRICE_ABOVE_MRP: price list % line % unit price % is above the MRP (% in this unit) on some of its days',
        p_code, ln.id, ln.unit_price, round(ceiling, 6) USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$;

-- ---------------------------------------------------------------- guards (replace 0044's)
CREATE OR REPLACE FUNCTION master.guard_price_list_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  today     DATE := core.company_today();
  yesterday DATE := core.company_today() - 1;
  in_force  BOOLEAN := OLD.status = 'ACTIVE' AND OLD.valid_from <= yesterday;
  lock_code TEXT := CASE WHEN OLD.status = 'ACTIVE' AND OLD.valid_from <= yesterday THEN 'PRICE_LIST_IN_FORCE' ELSE 'PRICE_LIST_LOCKED' END;
BEGIN
  -- Status moves (core/transition writes the history; this checks the business side).
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'PENDING_APPROVAL' THEN
      IF OLD.status <> 'DRAFT' OR NEW.submitted_by IS DISTINCT FROM core.current_user_id() THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: price list % is submitted from DRAFT by the submitter', OLD.code USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.status = 'ACTIVE' THEN
      IF OLD.status <> 'PENDING_APPROVAL' OR NOT EXISTS (
           SELECT 1 FROM core.approvals a WHERE a.doc_table = 'master.price_lists' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED')
         OR EXISTS (
           SELECT 1 FROM core.approvals a JOIN core.approval_steps s ON s.approval_id = a.id
            WHERE a.doc_table = 'master.price_lists' AND a.doc_id = NEW.id::text AND a.status = 'APPROVED'
              AND s.acted_by IN (NEW.created_by, NEW.submitted_by)) THEN
        RAISE EXCEPTION 'SEGREGATION_OF_DUTIES: price list % becomes ACTIVE only through its approval, by someone other than its creator and submitter',
          OLD.code USING ERRCODE = 'P0001';
      END IF;
    ELSIF NEW.status = 'DRAFT' AND OLD.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'INVALID_TRANSITION: price list % returns to DRAFT only when its approval is rejected', OLD.code USING ERRCODE = 'P0001';
    END IF;
    IF NEW.status IN ('PENDING_APPROVAL', 'ACTIVE') AND NEW.valid_from < today THEN
      RAISE EXCEPTION 'PRICE_LIST_BACKDATED: price list % starts on %, before today; move its first day', OLD.code, NEW.valid_from
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF OLD.status <> 'DRAFT' THEN
    -- Submitted or approved: who and what it prices are fixed.
    IF NEW.valid_from IS DISTINCT FROM OLD.valid_from
       OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id THEN
      RAISE EXCEPTION '%: price list % is %; its customer, currency and first day are fixed', lock_code, OLD.code, OLD.status
        USING ERRCODE = 'P0001';
    END IF;
    IF OLD.status = 'PENDING_APPROVAL' AND (NEW.valid_to IS DISTINCT FROM OLD.valid_to OR NEW.is_active IS DISTINCT FROM OLD.is_active) THEN
      RAISE EXCEPTION 'PRICE_LIST_LOCKED: price list % is waiting for approval', OLD.code USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF in_force THEN
    -- 0044: a day that has passed keeps its prices.
    IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
      RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % has been in force since %; its active switch is fixed', OLD.code, OLD.valid_from
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.valid_to IS DISTINCT FROM OLD.valid_to
       AND ((OLD.valid_to IS NOT NULL AND OLD.valid_to < yesterday)
            OR (NEW.valid_to IS NOT NULL AND NEW.valid_to < yesterday)) THEN
      RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % cannot end before % (a day that has passed keeps its prices)',
        OLD.code, yesterday USING ERRCODE = 'P0001';
    END IF;
  END IF;

  -- MRP: a submitted or approved list is re-checked whenever its days or its status change.
  IF NEW.status IN ('PENDING_APPROVAL', 'ACTIVE') AND NEW.is_active
     AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.valid_to IS DISTINCT FROM OLD.valid_to OR NOT OLD.is_active) THEN
    PERFORM master.assert_price_list_within_mrp(NEW.id, NEW.code, NEW.currency, NEW.valid_from, NEW.valid_to);
  END IF;
  RETURN NEW;
END;
$$;

-- A new list starts DRAFT (the service submits it for approval).
CREATE FUNCTION master.guard_price_list_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'DRAFT' OR NEW.submitted_by IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_TRANSITION: a price list is created DRAFT and becomes ACTIVE only through its approval' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_price_list_insert BEFORE INSERT ON master.price_lists
  FOR EACH ROW EXECUTE FUNCTION master.guard_price_list_insert();

CREATE OR REPLACE FUNCTION master.guard_price_line_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  list    master.price_lists%ROWTYPE;
  ceiling NUMERIC;
BEGIN
  SELECT * INTO list FROM master.price_lists WHERE id = NEW.price_list_id;
  IF TG_OP = 'UPDATE' AND NEW.price_list_id IS DISTINCT FROM OLD.price_list_id THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: a price line cannot move to another list' USING ERRCODE = 'P0001';
  END IF;
  IF list.status = 'ACTIVE' AND list.valid_from < core.company_today() THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % has been in force since %; put new prices on a new list',
      list.code, list.valid_from USING ERRCODE = 'P0001';
  END IF;
  IF list.status <> 'DRAFT' THEN
    RAISE EXCEPTION 'PRICE_LIST_LOCKED: price list % is %; its prices change only on a new list', list.code, list.status
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.is_active AND list.currency = 'PKR' THEN
    ceiling := master.mrp_ceiling(NEW.item_id, NEW.uom_id, list.valid_from, list.valid_to);
    IF ceiling IS NOT NULL AND NEW.unit_price > ceiling THEN
      RAISE EXCEPTION 'PRICE_ABOVE_MRP: unit price % is above the MRP (% in this unit) on some days of price list %',
        NEW.unit_price, round(ceiling, 6), list.code USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
