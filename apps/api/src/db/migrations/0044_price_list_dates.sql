-- 0044 · M5 task 2 · Price lists: one price per customer, item, unit and day; past days keep their prices.
-- (agent default 30-11-2026, PENDING OWNER; docs/decisions.md and docs/verification-list.md, Sales / Finance.)
--
-- Price lookup by date (master.price_on in the service): the customer's own list wins over the general list
-- (customer_id NULL), both matched on currency, item and unit, valid on that day, list and line active.
--
--   1. No two ACTIVE lists for the same customer (or both general) and currency cover the same day, so the
--      lookup has exactly one answer.
--   2. A day that has passed keeps its prices. Once a list's first day is before today (company calendar,
--      core.company_today()), its customer, currency, first day and active switch are fixed, and its lines
--      cannot be added, changed, activated or deactivated. Its last day may still move, but not to before
--      yesterday, and not at all once it has already ended before yesterday. New prices go on a new list
--      (the service's "supersede": ends this list the day before and copies its lines).
--   Creating or moving a list to start before today is refused in the service (PRICE_LIST_BACKDATED).

-- ---------------------------------------------------------------- 1. no overlapping active lists
-- btree_gist is installed by 0003. customer_id 0 never exists (identity starts at 1): it stands for "general".
ALTER TABLE master.price_lists ADD CONSTRAINT price_lists_no_overlap EXCLUDE USING gist (
  company_id WITH =,
  (COALESCE(customer_id, 0)) WITH =,
  currency WITH =,
  daterange(valid_from, valid_to, '[]') WITH &&
) WHERE (is_active);

-- ---------------------------------------------------------------- 2. past days keep their prices
CREATE FUNCTION master.guard_price_list_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  yesterday DATE := core.company_today() - 1;
BEGIN
  IF OLD.valid_from > yesterday THEN
    RETURN NEW;  -- not in force on any past day yet
  END IF;
  IF NEW.valid_from IS DISTINCT FROM OLD.valid_from
     OR NEW.customer_id IS DISTINCT FROM OLD.customer_id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % has been in force since %; its customer, currency, first day and active switch are fixed',
      OLD.code, OLD.valid_from USING ERRCODE = 'P0001';
  END IF;
  IF NEW.valid_to IS DISTINCT FROM OLD.valid_to
     AND ((OLD.valid_to IS NOT NULL AND OLD.valid_to < yesterday)
          OR (NEW.valid_to IS NOT NULL AND NEW.valid_to < yesterday)) THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % cannot end before % (a day that has passed keeps its prices)',
      OLD.code, yesterday USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_price_list_history BEFORE UPDATE ON master.price_lists
  FOR EACH ROW EXECUTE FUNCTION master.guard_price_list_history();

CREATE FUNCTION master.guard_price_line_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  list master.price_lists%ROWTYPE;
BEGIN
  SELECT * INTO list FROM master.price_lists WHERE id = NEW.price_list_id;
  IF TG_OP = 'UPDATE' AND NEW.price_list_id IS DISTINCT FROM OLD.price_list_id THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: a price line cannot move to another list' USING ERRCODE = 'P0001';
  END IF;
  IF list.valid_from < core.company_today() THEN
    RAISE EXCEPTION 'PRICE_LIST_IN_FORCE: price list % has been in force since %; put new prices on a new list',
      list.code, list.valid_from USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_price_line_history BEFORE INSERT OR UPDATE ON master.price_list_lines
  FOR EACH ROW EXECUTE FUNCTION master.guard_price_line_history();
