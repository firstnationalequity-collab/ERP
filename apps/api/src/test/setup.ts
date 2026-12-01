// Runs before every test file (vitest setupFiles).
// 1. The fixed test date (test/clock.ts), set before the test file is imported so top-level companyToday() sees it.
// 2. A freshly migrated test database whose default app.test_today is that date, with its fiscal year seeded.
import { beforeAll } from 'vitest';
import { databaseUrl } from '../config/env';
import { resetTestToday, seedTestFiscalYear } from './clock';
import { resetTestDatabase } from './db';

resetTestToday();

beforeAll(async () => {
  await resetTestDatabase();
  await seedTestFiscalYear(databaseUrl);
}, 30_000);
