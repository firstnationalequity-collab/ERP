// The fixed test date (decisions.md "Fixed test date"). Every test file runs on TEST_TODAY unless it moves the clock
// itself, so a suite never breaks because the real calendar crossed a month or a fiscal year.
//
// - setup.ts sets TEST_TODAY before the test file is imported (so a file's top-level `companyToday()` sees it).
// - resetTestDatabase() makes it the test database's default `app.test_today`, so raw pg sessions in tests and
//   transactions opened through withTransaction() read the same day from core.today().
// - After each reset the fiscal year that holds TEST_TODAY is seeded, all periods OPEN, unless the file called
//   ownFiscalPeriods() (files that test period creation, closing order or a closed period make their own).
import { fiscalYearOf, monthlyPeriods } from '@albert/shared';
import pg from 'pg';
import { setTestToday } from '../core/dates';

/** The day every test runs on unless it sets another. The day the GRN / landed-cost fixtures were written for. */
export const TEST_TODAY = '2026-11-30';

/** Back to the fixed test date (use this, not setTestToday(null), after a test that moved the clock). */
export function resetTestToday(): void {
  setTestToday(TEST_TODAY);
}

let seedPeriods = true;

/** Call at the top level of a test file that creates its own fiscal periods: setup then seeds none. */
export function ownFiscalPeriods(): void {
  seedPeriods = false;
}

/** Seed the fiscal year holding TEST_TODAY (12 OPEN periods, created by SYSTEM), unless the file opted out. */
export async function seedTestFiscalYear(connectionString: string): Promise<void> {
  if (!seedPeriods) return;
  const fy = fiscalYearOf(TEST_TODAY);
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', '1', true), set_config('app.company_id', '1', true)`);
    for (const p of monthlyPeriods(fy)) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
        [fy.label, p.periodNo, p.name, p.startDate, p.endDate],
      );
      await client.query(
        `INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('core.fiscal_periods', $1, NULL, 'OPEN', 1)`,
        [rows[0]!.id],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

/** The id of the seeded period that holds `date` (throws when there is none). */
export async function testPeriodId(q: Pick<pg.Client, 'query'>, date: string): Promise<string> {
  const { rows } = await q.query<{ id: string }>(`SELECT id FROM core.fiscal_periods WHERE $1::date BETWEEN start_date AND end_date`, [date]);
  if (!rows[0]) throw new Error(`no fiscal period holds ${date}`);
  return rows[0].id;
}
