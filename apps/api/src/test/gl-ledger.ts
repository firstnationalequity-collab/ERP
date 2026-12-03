// Inventory GL = Σ own-stock ledger value (rule 5; architecture §6), the same check as glEqualsLedger() in
// m3-done-when.test.ts, for suites that drive their flows through the AR fixtures.
import { sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { systemContext, withTransaction } from '../db/client';

export async function glEqualsLedger(): Promise<void> {
  const { gl, ledger } = await withTransaction(systemContext('Read GL and stock ledger totals'), async (tx) => (
    await tx.execute<{ gl: string; ledger: string }>(sql`
      SELECT
        (SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text FROM fin.journal_lines l
           JOIN fin.journal_entries e ON e.id = l.entry_id
          WHERE e.status IN ('POSTED', 'REVERSED')
            AND l.account_id IN (SELECT account_id FROM fin.posting_rules WHERE account_role = 'INVENTORY')) AS gl,
        (SELECT coalesce(sum(m.value), 0)::numeric(18,2)::text FROM inv.stock_movements m
           JOIN inv.lots l ON l.id = m.lot_id WHERE l.owner_type = 'OWN') AS ledger`)
  ).rows[0]!);
  expect(gl).toBe(ledger);
}
