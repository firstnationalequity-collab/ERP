// Business dates are 'YYYY-MM-DD' in the company time zone (Asia/Karachi), never the server's or UTC's
// calendar day: a document made at 02:00 PKT on 1 July belongs to the new fiscal year.
//
// companyToday() is the TS twin of the DB clock core.today() (0046): both return the company's calendar day unless a
// test has set a test date. withTransaction() passes that date to the DB (app.test_today), so services and guards
// see the same day. Tests move the clock instead of switching DB guards off (decisions.md "Test clock").
import { env } from '../config/env';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: env.COMPANY_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
let testToday: string | null = null;

/** Throws unless NODE_ENV is 'test'. Exported so the refusal itself is tested. */
export function assertTestClockAllowed(nodeEnv: string): void {
  if (nodeEnv !== 'test') {
    throw new Error(`TEST_CLOCK_REFUSED: the test date can only be set with NODE_ENV=test (now "${nodeEnv}")`);
  }
}

/**
 * Tests only: make "today" `date` ('YYYY-MM-DD') for the TS code and for every transaction opened through
 * withTransaction(); `null` returns to the real calendar. Refused unless NODE_ENV=test (never in production);
 * the DB refuses it too outside a *_test database.
 */
export function setTestToday(date: string | null): void {
  assertTestClockAllowed(env.NODE_ENV);
  if (date !== null && (!ISO_DATE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`)))) {
    throw new Error(`setTestToday: '${date}' is not a YYYY-MM-DD date`);
  }
  testToday = date;
}

/** The test date in force, or null (always null outside NODE_ENV=test). */
export function testTodayInForce(): string | null {
  return testToday;
}

/**
 * Today's business date in the company time zone, as 'YYYY-MM-DD' (the test date while a test has set one).
 * With `now`, the company calendar day of that instant (no test date involved).
 */
export function companyToday(now?: Date): string {
  if (now === undefined && testToday !== null) return testToday;
  return formatter.format(now ?? new Date());
}

/** A 'YYYY-MM-DD' calendar date moved by `days` (calendar arithmetic, no time zone involved). */
export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
