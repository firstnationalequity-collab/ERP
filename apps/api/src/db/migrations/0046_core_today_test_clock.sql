-- 0046: one business clock, core.today(), with a test-only date (decisions.md "Test clock", 30-11-2026).
--
-- Tests used to switch guard triggers off (ALTER TABLE ... DISABLE TRIGGER) inside their own transaction to move a
-- price list or a lot's expiry into the past. Tests must never disable a DB guard. Instead they move the clock:
--
--   core.today() = the company's calendar day (Asia/Karachi), unless the transaction-local setting app.test_today
--   ('YYYY-MM-DD') is set. withTransaction() sets it only while a test has set the TS clock
--   (core/dates.ts setTestToday, refused unless NODE_ENV=test). The DB also refuses it outside a *_test database
--   (same rule as test/db.ts assertTestDatabase), so a production session can never move the date.
--
-- core.company_today() (0035) is replaced everywhere by core.today() and dropped: every date guard reads one clock.

CREATE FUNCTION core.today() RETURNS DATE
LANGUAGE plpgsql STABLE AS $$
DECLARE
  t TEXT := current_setting('app.test_today', true);
BEGIN
  IF t IS NULL OR t = '' THEN
    RETURN (now() AT TIME ZONE 'Asia/Karachi')::date;
  END IF;
  IF current_database() NOT LIKE '%\_test' THEN
    RAISE EXCEPTION 'TEST_CLOCK_REFUSED: app.test_today is only allowed in a *_test database' USING ERRCODE = 'P0001';
  END IF;
  RETURN t::date;
END;
$$;

-- Repoint every function that read core.company_today() (0035–0045 guards and lot-date rules) to core.today().
-- Mechanical rename only: each body is re-created from its own definition with that one call replaced.
DO $$
DECLARE
  f RECORD;
  n INT := 0;
BEGIN
  FOR f IN
    SELECT p.oid, pg_get_functiondef(p.oid) AS def
    FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
    WHERE s.nspname IN ('core', 'master', 'inv', 'sales', 'purch', 'qc', 'prod', 'qa', 'fin')
      AND p.prokind = 'f'
      AND p.proname <> 'company_today'
      AND p.prosrc LIKE '%core.company\_today()%'
  LOOP
    EXECUTE replace(f.def, 'core.company_today()', 'core.today()');
    n := n + 1;
  END LOOP;
  IF n = 0 THEN
    RAISE EXCEPTION '0046: expected functions that use core.company_today()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname <> 'company_today' AND prosrc LIKE '%company\_today%') THEN
    RAISE EXCEPTION '0046: a function still uses core.company_today()';
  END IF;
END;
$$;

DROP FUNCTION core.company_today();
