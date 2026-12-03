// Queries for the inventory account map (0074). No business rules here: see inventory-accounts.service.ts.
import { and, eq, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { accounts, inventoryAccountMap } from '../../db/schema/fin';

export async function account(q: Queryable, companyId: string, id: string) {
  const [row] = await q.select().from(accounts).where(and(eq(accounts.companyId, companyId), eq(accounts.id, id)));
  return row;
}

/** The category's account now (latest map row). Read under the category's lock (engines/posting). */
export async function currentAccount(q: Queryable, companyId: string, itemCategoryId: string) {
  const { rows } = await q.execute<{ accountId: string; accountCode: string }>(sql`
    SELECT m.account_id::text AS "accountId", a.code AS "accountCode"
      FROM fin.inventory_account_map m JOIN fin.accounts a ON a.id = m.account_id
     WHERE m.company_id = ${companyId} AND m.item_category_id = ${itemCategoryId} ORDER BY m.id DESC LIMIT 1`);
  return rows[0];
}

export async function insertMap(tx: Tx, v: typeof inventoryAccountMap.$inferInsert): Promise<string> {
  const [row] = await tx.insert(inventoryAccountMap).values(v).returning({ id: inventoryAccountMap.id });
  if (!row) throw new Error('inventory account map insert returned no row');
  return row.id;
}

/** Every map row, newest first, with account codes and the reclassification journal it posted. */
export async function mapRows(q: Queryable, companyId: string) {
  const { rows } = await q.execute<{
    id: string; itemCategoryId: string; accountId: string; accountCode: string; accountName: string;
    previousAccountCode: string | null; effectiveDate: string | null; stockValue: string; reason: string | null;
    createdBy: string; createdAt: string; reclassEntryId: string | null; reclassDocNo: string | null;
  }>(sql`
    SELECT m.id::text AS id, m.item_category_id::text AS "itemCategoryId", m.account_id::text AS "accountId",
           a.code AS "accountCode", a.name AS "accountName", p.code AS "previousAccountCode",
           m.effective_date::text AS "effectiveDate", m.stock_value::text AS "stockValue", m.reason,
           m.created_by::text AS "createdBy", m.created_at AS "createdAt",
           e.id::text AS "reclassEntryId", e.doc_no AS "reclassDocNo"
      FROM fin.inventory_account_map m
      JOIN fin.accounts a ON a.id = m.account_id
      LEFT JOIN fin.accounts p ON p.id = m.previous_account_id
      LEFT JOIN fin.journal_entries e ON e.company_id = m.company_id AND e.source_type = 'INVENTORY_ACCOUNT_MAP'
           AND e.source_id = m.id AND e.event = 'INVENTORY_RECLASS' AND e.reversal_of IS NULL
     WHERE m.company_id = ${companyId}
     ORDER BY m.id DESC`);
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }));
}
