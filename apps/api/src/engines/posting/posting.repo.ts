// Queries on the `fin` journal tables and posting rules, for engines/posting only (no business rules).
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import type { AccountRole, PostingEvent } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { assetCategories, journalEntries, journalLines, postingRules } from '../../db/schema/fin';

export type EntryRow = typeof journalEntries.$inferSelect;
export type LineRow = typeof journalLines.$inferSelect;

/** 0091: the asset category's cost, accumulated depreciation or depreciation expense account (undefined: no category). */
export async function assetCategoryAccount(
  q: Queryable,
  companyId: string,
  assetCategoryId: string,
  role: 'FIXED_ASSET_COST' | 'ACCUMULATED_DEPRECIATION' | 'DEPRECIATION_EXPENSE',
): Promise<string | undefined> {
  const [row] = await q
    .select({ cost: assetCategories.costAccountId, accum: assetCategories.accumAccountId, expense: assetCategories.expenseAccountId })
    .from(assetCategories)
    .where(and(eq(assetCategories.companyId, companyId), eq(assetCategories.id, assetCategoryId)));
  if (!row) return undefined;
  return role === 'FIXED_ASSET_COST' ? row.cost : role === 'ACCUMULATED_DEPRECIATION' ? row.accum : row.expense;
}

/**
 * The account for one leg of an event: the active rule for (event, role, item category), else the active default
 * rule (no category). undefined when neither exists.
 */
export async function ruleAccount(
  q: Queryable,
  companyId: string,
  event: PostingEvent,
  role: AccountRole,
  itemCategoryId: string | null,
): Promise<string | undefined> {
  const rows = await q
    .select({ accountId: postingRules.accountId, itemCategoryId: postingRules.itemCategoryId })
    .from(postingRules)
    .where(
      and(
        eq(postingRules.companyId, companyId),
        eq(postingRules.event, event),
        eq(postingRules.accountRole, role),
        eq(postingRules.isActive, true),
        itemCategoryId === null
          ? isNull(postingRules.itemCategoryId)
          : or(eq(postingRules.itemCategoryId, itemCategoryId), isNull(postingRules.itemCategoryId)),
      ),
    );
  return (rows.find((r) => r.itemCategoryId !== null) ?? rows[0])?.accountId;
}

export async function insertEntry(tx: Tx, v: typeof journalEntries.$inferInsert): Promise<EntryRow> {
  const [row] = await tx.insert(journalEntries).values(v).returning();
  if (!row) throw new Error('journal entry insert returned no row');
  return row;
}

export async function insertLines(tx: Tx, rows: (typeof journalLines.$inferInsert)[]): Promise<void> {
  if (rows.length) await tx.insert(journalLines).values(rows);
}

export async function findEntry(q: Queryable, companyId: string, id: string): Promise<EntryRow | undefined> {
  const [row] = await q.select().from(journalEntries).where(and(eq(journalEntries.companyId, companyId), eq(journalEntries.id, id)));
  return row;
}

/** SELECT ... FOR UPDATE on one entry (a reversal locks its original first). */
export async function lockEntry(tx: Tx, companyId: string, id: string): Promise<EntryRow | undefined> {
  const [row] = await tx
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), eq(journalEntries.id, id)))
    .for('update');
  return row;
}

export async function linesOf(q: Queryable, entryId: string): Promise<LineRow[]> {
  return q.select().from(journalLines).where(eq(journalLines.entryId, entryId)).orderBy(asc(journalLines.lineNo));
}

/** Re-read after posting (posted_at / posted_by / period are set by the guard trigger). */
export async function reloadEntry(q: Queryable, id: string): Promise<EntryRow> {
  const [row] = await q.select().from(journalEntries).where(eq(journalEntries.id, id));
  if (!row) throw new Error(`journal entry ${id} vanished`);
  return row;
}

/** Journal entries naming a source document (newest last). */
export async function entriesOfSource(q: Queryable, companyId: string, sourceType: string, sourceId: string): Promise<EntryRow[]> {
  return q
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, companyId), eq(journalEntries.sourceType, sourceType), eq(journalEntries.sourceId, sourceId)))
    .orderBy(asc(journalEntries.id));
}

/**
 * The inventory account in force for an item category (0074: the latest fin.inventory_account_map row) and the day a
 * remap took effect. Takes the category's shared advisory lock first, so a remap (exclusive lock) waits for stock
 * journals in flight and later ones see the new account.
 */
export async function inventoryAccountOf(
  tx: Tx,
  companyId: string,
  itemCategoryId: string,
): Promise<{ accountId: string; effectiveDate: string | null } | undefined> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(74, ${itemCategoryId}::bigint::int)`);
  const { rows } = await tx.execute<{ accountId: string; effectiveDate: string | null }>(sql`
    SELECT account_id::text AS "accountId", effective_date::text AS "effectiveDate" FROM fin.inventory_account_map
     WHERE company_id = ${companyId} AND item_category_id = ${itemCategoryId} ORDER BY id DESC LIMIT 1`);
  return rows[0];
}

/** The exclusive per-category lock a remap holds while it values the category's stock (see inventoryAccountOf). */
export async function lockInventoryCategory(tx: Tx, itemCategoryId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(74, ${itemCategoryId}::bigint::int)`);
}

/** Every inventory control account (fin.is_inventory_account: mapped to a category, or an INVENTORY posting rule). */
export async function inventoryAccounts(q: Queryable, companyId: string): Promise<Set<string>> {
  const { rows } = await q.execute<{ id: string }>(sql`
    SELECT a.id::text AS id FROM fin.accounts a WHERE a.company_id = ${companyId} AND fin.is_inventory_account(a.company_id, a.id)`);
  return new Set(rows.map((r) => r.id));
}

/** Every account a posting rule (active or not, any event) maps to a role. */
export async function accountsOfRole(q: Queryable, companyId: string, role: AccountRole): Promise<Set<string>> {
  const rows = await q
    .selectDistinct({ accountId: postingRules.accountId })
    .from(postingRules)
    .where(and(eq(postingRules.companyId, companyId), eq(postingRules.accountRole, role)));
  return new Set(rows.map((r) => r.accountId));
}

/** One vendor's lines on the accounts of a role (POSTED and REVERSED entries both stand: a reversal is its own entry). */
export async function vendorSubledger(
  q: Queryable,
  companyId: string,
  role: AccountRole,
  vendorId: string,
  period: { from?: string; to?: string },
): Promise<{
  opening: string;
  lines: { entryId: string; docNo: string; entryDate: string; sourceType: string; sourceId: string | null; narration: string; debit: string; credit: string }[];
}> {
  const base = sql`FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
    WHERE e.company_id = ${companyId} AND e.status IN ('POSTED', 'REVERSED') AND l.vendor_id = ${vendorId}
      AND l.account_id IN (SELECT pr.account_id FROM fin.posting_rules pr WHERE pr.company_id = ${companyId} AND pr.account_role = ${role})`;
  const opening = period.from
    ? ((await q.execute<{ v: string }>(sql`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v ${base} AND e.entry_date < ${period.from}`)).rows[0]?.v ?? '0')
    : '0';
  const rows = (
    await q.execute<{
      entry_id: string;
      doc_no: string;
      entry_date: string;
      source_type: string;
      source_id: string | null;
      narration: string;
      debit: string;
      credit: string;
    }>(sql`SELECT e.id::text AS entry_id, e.doc_no, e.entry_date::text AS entry_date, e.source_type, e.source_id::text AS source_id,
                  coalesce(l.narration, e.narration) AS narration, l.debit::text AS debit, l.credit::text AS credit
             ${base}
             ${period.from ? sql`AND e.entry_date >= ${period.from}` : sql``}
             ${period.to ? sql`AND e.entry_date <= ${period.to}` : sql``}
            ORDER BY e.entry_date, e.id, l.line_no`)
  ).rows;
  return {
    opening,
    lines: rows.map((r) => ({
      entryId: r.entry_id,
      docNo: r.doc_no,
      entryDate: r.entry_date,
      sourceType: r.source_type,
      sourceId: r.source_id,
      narration: r.narration,
      debit: r.debit,
      credit: r.credit,
    })),
  };
}

/** debit − credit of one customer's lines on the accounts a role maps to (POSTED / REVERSED journals). */
export async function customerBalance(q: Queryable, companyId: string, role: AccountRole, customerId: string): Promise<string> {
  const rows = await q.execute<{ v: string }>(sql`
    SELECT coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
     WHERE e.company_id = ${companyId} AND e.status IN ('POSTED', 'REVERSED') AND l.customer_id = ${customerId}
       AND l.account_id IN (SELECT pr.account_id FROM fin.posting_rules pr WHERE pr.company_id = ${companyId} AND pr.account_role = ${role})`);
  return rows.rows[0]?.v ?? '0.00';
}

/** Σ (debit − credit) of a production order's lines on the accounts a role maps to, in posted / reversed journals. */
export async function productionOrderRoleBalance(q: Queryable, companyId: string, role: AccountRole, orderId: string): Promise<string> {
  const { rows } = await q.execute<{ v: string }>(sql`SELECT coalesce(sum(l.debit - l.credit), 0)::text AS v
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
     WHERE e.company_id = ${companyId} AND e.status IN ('POSTED', 'REVERSED') AND l.production_order_id = ${orderId}
       AND l.account_id IN (SELECT pr.account_id FROM fin.posting_rules pr WHERE pr.company_id = ${companyId} AND pr.account_role = ${role})`);
  return rows[0]?.v ?? '0';
}
