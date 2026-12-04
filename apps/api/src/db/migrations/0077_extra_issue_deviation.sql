-- 0077_extra_issue_deviation (owner 2026-12-03, core enhancement 2 answer).
-- An extra issue that takes a material line's extra issues above prod.extra_issue.deviation_pct (default 5) per cent
-- of the line's planned quantity must name an OPEN deviation of that batch. "The line's extra issues" = every extra
-- plan row of the line, this one included (so splitting an extra issue into small ones does not avoid the rule); "the
-- line's planned quantity" = the line's release lot plan (its non-extra rows). The service refuses first
-- (DEVIATION_REQUIRED, DEVIATION_NOT_OPEN); the database re-checks here. A deviation may also be named below the limit.

ALTER TABLE prod.production_order_lots
  ADD COLUMN extra_deviation_id BIGINT REFERENCES qa.deviations (id) ON DELETE RESTRICT,
  ADD CONSTRAINT production_order_lots_extra_deviation CHECK (extra_deviation_id IS NULL OR is_extra);

-- Mirrors the setting prod.extra_issue.deviation_pct (modules/production/production.settings.ts).
CREATE FUNCTION prod.extra_issue_deviation_pct(p_company BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT (s.value #>> '{}')::numeric FROM core.settings s
                    WHERE s.company_id = p_company AND s.key = 'prod.extra_issue.deviation_pct'), 5);
$$;

CREATE FUNCTION prod.check_extra_issue_deviation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  planned NUMERIC;
  extra   NUMERIC;
  pct     NUMERIC;
  d       RECORD;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.extra_deviation_id IS DISTINCT FROM OLD.extra_deviation_id THEN
      RAISE EXCEPTION 'RECORD_LOCKED: the deviation of an extra issue is fixed when it is authorised' USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT NEW.is_extra THEN
    RETURN NEW;
  END IF;
  IF NEW.extra_deviation_id IS NOT NULL THEN
    SELECT order_id, status, doc_no INTO d FROM qa.deviations WHERE id = NEW.extra_deviation_id;
    IF d.order_id IS DISTINCT FROM NEW.order_id OR d.status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'DEVIATION_NOT_OPEN: deviation % is not an OPEN deviation of this batch', coalesce(d.doc_no, NEW.extra_deviation_id::text)
        USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;
  SELECT coalesce(sum(planned_qty) FILTER (WHERE NOT is_extra), 0), coalesce(sum(planned_qty) FILTER (WHERE is_extra), 0)
    INTO planned, extra
    FROM prod.production_order_lots WHERE material_id = NEW.material_id;
  pct := prod.extra_issue_deviation_pct(NEW.company_id);
  IF extra + NEW.planned_qty > planned * pct / 100 THEN
    RAISE EXCEPTION 'DEVIATION_REQUIRED: extra issues of % on this line exceed % per cent of its planned %; name an OPEN deviation of the batch',
      extra + NEW.planned_qty, pct, planned USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

-- Named to fire after guard_production_order_lots (BEFORE triggers run in name order).
CREATE TRIGGER verify_extra_issue_deviation BEFORE INSERT OR UPDATE ON prod.production_order_lots
  FOR EACH ROW EXECUTE FUNCTION prod.check_extra_issue_deviation();
