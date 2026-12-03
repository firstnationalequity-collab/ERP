import { sql } from 'drizzle-orm';
import type { AccountType } from '@albert/shared';
import type { Queryable } from '../../db/client';

export interface AccountBalance {
  id: string;
  code: string;
  name: string;
  type: AccountType;
  groupCode: string;
  groupName: string;
  opening: string;
  debit: string;
  credit: string;
  other: string;
  ytd: string;
}

export async function accountBalances(q: Queryable, companyId: string, periods: {
  from: string; to: string; ytdFrom: string; compareFrom: string | null; compareTo: string | null;
}, costCenterId?: string) {
  const { from, to, ytdFrom, compareFrom, compareTo } = periods;
  const { rows } = await q.execute(sql<AccountBalance>`
    WITH activity AS (
      SELECT l.account_id,
        coalesce(sum(l.debit - l.credit) FILTER (WHERE e.entry_date < ${from}::date), 0) AS opening,
        coalesce(sum(l.debit) FILTER (WHERE e.entry_date BETWEEN ${from}::date AND ${to}::date), 0) AS debit,
        coalesce(sum(l.credit) FILTER (WHERE e.entry_date BETWEEN ${from}::date AND ${to}::date), 0) AS credit,
        coalesce(sum(l.debit - l.credit) FILTER (WHERE e.entry_date BETWEEN ${ytdFrom}::date AND ${to}::date), 0) AS ytd,
        coalesce(sum(l.debit - l.credit) FILTER (WHERE e.entry_date BETWEEN ${compareFrom}::date AND ${compareTo}::date), 0) AS other
      FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id = e.id
      WHERE e.company_id = ${companyId} AND e.status IN ('POSTED', 'REVERSED')
        AND e.entry_date <= greatest(${to}::date, ${compareTo}::date)
        AND (${costCenterId ?? null}::bigint IS NULL OR l.cost_center_id = ${costCenterId ?? null}::bigint)
      GROUP BY l.account_id
    )
    SELECT a.id, a.code, a.name, a.type, coalesce(p.code, a.code) AS "groupCode", coalesce(p.name, a.name) AS "groupName",
      coalesce(b.opening, 0) AS opening, coalesce(b.debit, 0) AS debit, coalesce(b.credit, 0) AS credit,
      coalesce(b.other, 0) AS other, coalesce(b.ytd, 0) AS ytd
    FROM fin.accounts a LEFT JOIN fin.accounts p ON p.id = a.parent_id LEFT JOIN activity b ON b.account_id = a.id
    WHERE a.company_id = ${companyId} AND a.is_postable AND (a.is_active OR b.account_id IS NOT NULL)
    ORDER BY a.code`);
  return rows as unknown as AccountBalance[];
}

interface LedgerLine {
  id: string;
  date: string;
  journalId: string;
  docNo: string;
  sourceType: string;
  sourceId: string | null;
  narration: string;
  debit: string;
  credit: string;
  balance: string;
}

export async function ledger(q: Queryable, companyId: string, accountId: string, from: string, to: string, costCenterId?: string) {
  const { rows } = await q.execute(sql<LedgerLine>`
    WITH account_lines AS (
      SELECT l.id, l.line_no, e.entry_date, e.id AS journal_id, e.doc_no, e.source_type, e.source_id,
        coalesce(l.narration, e.narration) AS narration, l.debit, l.credit,
        sum(l.debit - l.credit) OVER (ORDER BY e.entry_date, e.id, l.line_no ROWS UNBOUNDED PRECEDING) AS balance
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE e.company_id = ${companyId} AND l.account_id = ${accountId}
        AND e.status IN ('POSTED', 'REVERSED') AND e.entry_date <= ${to}::date
        AND (${costCenterId ?? null}::bigint IS NULL OR l.cost_center_id = ${costCenterId ?? null}::bigint)
    )
    SELECT id, entry_date::text AS date, journal_id AS "journalId", doc_no AS "docNo", source_type AS "sourceType",
      source_id AS "sourceId", narration, debit, credit, balance
    FROM account_lines WHERE entry_date >= ${from}::date
    ORDER BY entry_date, journal_id, line_no LIMIT 20001`);
  return rows as unknown as LedgerLine[];
}

export async function inventoryGlBalance(q: Queryable, companyId: string, asOf: string): Promise<string> {
  const { rows } = await q.execute(sql`
    SELECT coalesce(sum(l.debit - l.credit), 0)::text AS balance
    FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id = e.id
    WHERE e.company_id = ${companyId} AND e.entry_date <= ${asOf}::date AND e.status IN ('POSTED', 'REVERSED')
      AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id = e.company_id
        AND r.account_id = l.account_id AND r.account_role = 'INVENTORY')`);
  return String(rows[0]?.balance ?? '0');
}

/** Inventory GL balance per INVENTORY-mapped account on a date. */
export async function inventoryGlByAccount(q: Queryable, companyId: string, asOf: string) {
  const { rows } = await q.execute<{ accountId: string; code: string; name: string; balance: string }>(sql`
    SELECT a.id::text AS "accountId", a.code, a.name, coalesce(sum(l.debit - l.credit) FILTER (
        WHERE e.status IN ('POSTED', 'REVERSED') AND e.entry_date <= ${asOf}::date), 0)::text AS balance
    FROM fin.accounts a
    LEFT JOIN fin.journal_lines l ON l.account_id = a.id
    LEFT JOIN fin.journal_entries e ON e.id = l.entry_id
    WHERE a.company_id = ${companyId}
      AND EXISTS (SELECT FROM fin.posting_rules r WHERE r.company_id = a.company_id AND r.account_id = a.id AND r.account_role = 'INVENTORY')
    GROUP BY a.id, a.code, a.name ORDER BY a.code`);
  return rows;
}

/**
 * The inventory account an item category's stock lives on: its own active INVENTORY rule, else the default rule
 * (lowest rule id when several events are mapped). A category mapped to different accounts per event shows as a
 * difference on the reconciliation, for Finance to correct.
 */
export async function inventoryAccountOfCategories(q: Queryable, companyId: string, categoryIds: string[]) {
  const result = new Map<string, string | null>();
  if (!categoryIds.length) return result;
  const ids = sql.join(categoryIds.map((id) => sql`${id}::bigint`), sql`, `);
  const { rows } = await q.execute<{ categoryId: string; accountId: string | null }>(sql`
    SELECT c.id::text AS "categoryId", coalesce(
      (SELECT r.account_id FROM fin.posting_rules r WHERE r.company_id = ${companyId} AND r.account_role = 'INVENTORY'
         AND r.item_category_id = c.id AND r.is_active ORDER BY r.id LIMIT 1),
      (SELECT r.account_id FROM fin.posting_rules r WHERE r.company_id = ${companyId} AND r.account_role = 'INVENTORY'
         AND r.item_category_id IS NULL AND r.is_active ORDER BY r.id LIMIT 1))::text AS "accountId"
    FROM unnest(ARRAY[${ids}]) AS c(id)`);
  for (const row of rows) result.set(row.categoryId, row.accountId);
  return result;
}
