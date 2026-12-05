// Queries for bank reconciliation (0108, FIN-02). No business rules here: see bank.service.ts.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { bankMatchLines, bankMatches, bankReconciliations, bankStatementLines } from '../../db/schema/fin';

export type StatementLineRow = typeof bankStatementLines.$inferSelect;
export type MatchRow = typeof bankMatches.$inferSelect;
export type ReconciliationRow = typeof bankReconciliations.$inferSelect;

/** Bank accounts: active postable accounts named with role BANK in an active posting rule. */
export async function bankAccounts(q: Queryable, companyId: string) {
  const { rows } = await q.execute<{ id: string; code: string; name: string; lockedThrough: string | null }>(sql`
    SELECT a.id::text AS id, a.code, a.name, fin.bank_locked_through(a.id)::text AS "lockedThrough"
      FROM fin.accounts a
     WHERE a.company_id = ${companyId} AND a.is_active AND fin.is_bank_account(a.company_id, a.id)
     ORDER BY a.code`);
  return rows;
}

export async function lockedThrough(q: Queryable, accountId: string): Promise<string | null> {
  const { rows } = await q.execute<{ d: string | null }>(sql`SELECT fin.bank_locked_through(${accountId})::text AS d`);
  return rows[0]?.d ?? null;
}

export async function insertStatementLine(tx: Tx, v: typeof bankStatementLines.$inferInsert): Promise<string> {
  const [row] = await tx.insert(bankStatementLines).values(v).returning({ id: bankStatementLines.id });
  if (!row) throw new Error('statement line insert returned no row');
  return row.id;
}

export async function statementLines(q: Queryable, companyId: string, f: { accountId: string; from?: string; to?: string; ids?: string[]; lock?: boolean }) {
  const { rows } = await q.execute<StatementLineRow & { matchId: string | null }>(sql`
    SELECT s.id::text AS "id", s.company_id::text AS "companyId", s.account_id::text AS "accountId", s.txn_date::text AS "txnDate",
           s.description, s.reference, s.amount::text AS amount, s.source, s.import_ref AS "importRef", s.status,
           s.void_reason AS "voidReason", s.created_at AS "createdAt", s.created_by::text AS "createdBy",
           s.updated_at AS "updatedAt", s.updated_by::text AS "updatedBy",
           (SELECT ml.match_id::text FROM fin.bank_match_lines ml WHERE ml.statement_line_id = s.id AND ml.is_active) AS "matchId"
      FROM fin.bank_statement_lines s
     WHERE s.company_id = ${companyId} AND s.account_id = ${f.accountId}
       ${f.from ? sql`AND s.txn_date >= ${f.from}::date` : sql``}
       ${f.to ? sql`AND s.txn_date <= ${f.to}::date` : sql``}
       ${f.ids ? sql`AND s.id = ANY(${`{${f.ids.join(',')}}`}::bigint[])` : sql``}
     ORDER BY s.txn_date, s.id LIMIT 5000 ${f.lock ? sql`FOR UPDATE OF s` : sql``}`);
  return rows;
}

export type BookLineRow = {
  journalLineId: string;
  entryId: string;
  docNo: string;
  entryDate: string;
  sourceType: string;
  narration: string;
  amount: string;
  reversalOf: string | null;
  references: string[];
  matchId: string | null;
};

/** Posted lines of the bank account (entries POSTED or REVERSED), with their match references. */
export async function bookLines(q: Queryable, companyId: string, f: { accountId: string; from?: string; to?: string; ids?: string[] }): Promise<BookLineRow[]> {
  const { rows } = await q.execute<BookLineRow>(sql`
    SELECT l.id::text AS "journalLineId", e.id::text AS "entryId", e.doc_no AS "docNo", e.entry_date::text AS "entryDate",
           e.source_type AS "sourceType", coalesce(l.narration, e.narration) AS narration, (l.debit - l.credit)::text AS amount,
           e.reversal_of::text AS "reversalOf", fin.bank_book_refs(e.id) AS "references",
           (SELECT ml.match_id::text FROM fin.bank_match_lines ml WHERE ml.journal_line_id = l.id AND ml.is_active) AS "matchId"
      FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
     WHERE l.company_id = ${companyId} AND l.account_id = ${f.accountId} AND e.status IN ('POSTED', 'REVERSED')
       ${f.from ? sql`AND e.entry_date >= ${f.from}::date` : sql``}
       ${f.to ? sql`AND e.entry_date <= ${f.to}::date` : sql``}
       ${f.ids ? sql`AND l.id = ANY(${`{${f.ids.join(',')}}`}::bigint[])` : sql``}
     ORDER BY e.entry_date, l.id LIMIT 5000`);
  return rows;
}

export async function insertMatch(tx: Tx, v: { accountId: string; kind: 'AUTO' | 'MANUAL'; matchDate: string }): Promise<string> {
  const [row] = await tx.insert(bankMatches).values({ ...v, status: 'ACTIVE' }).returning({ id: bankMatches.id });
  if (!row) throw new Error('match insert returned no row');
  return row.id;
}

export async function insertMatchLines(tx: Tx, matchId: string, statementLineIds: string[], journalLineIds: string[]): Promise<void> {
  const rows = [
    ...statementLineIds.map((id) => ({ matchId, statementLineId: id, journalLineId: null, amount: '0' })),
    ...journalLineIds.map((id) => ({ matchId, statementLineId: null, journalLineId: id, amount: '0' })),
  ];
  if (rows.length) await tx.insert(bankMatchLines).values(rows);
}

export async function findMatch(q: Queryable, companyId: string, id: string, lock = false): Promise<MatchRow | undefined> {
  const query = q.select().from(bankMatches).where(and(eq(bankMatches.companyId, companyId), eq(bankMatches.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function deactivateMatchLines(tx: Tx, matchId: string): Promise<void> {
  await tx.update(bankMatchLines).set({ isActive: false }).where(and(eq(bankMatchLines.matchId, matchId), eq(bankMatchLines.isActive, true)));
}

/** Lock the bank account's matching (one matcher at a time per account). */
export async function lockAccountForMatching(tx: Tx, accountId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fin.bank_match'), ${Number(accountId)}::int)`);
}

export async function reconciliations(q: Queryable, companyId: string, f: { accountId?: string; id?: string }) {
  const { rows } = await q.execute<ReconciliationRow & { accountCode: string; accountName: string }>(sql`
    SELECT r.id::text AS "id", r.company_id::text AS "companyId", r.account_id::text AS "accountId", r.month::text AS "month",
           r.statement_opening::text AS "statementOpening", r.statement_closing::text AS "statementClosing", r.status,
           r.book_balance::text AS "bookBalance", r.locked_by::text AS "lockedBy", r.locked_at AS "lockedAt", r.esign_id::text AS "esignId",
           r.notes, r.created_at AS "createdAt", r.created_by::text AS "createdBy", r.updated_at AS "updatedAt", r.updated_by::text AS "updatedBy",
           a.code AS "accountCode", a.name AS "accountName"
      FROM fin.bank_reconciliations r JOIN fin.accounts a ON a.id = r.account_id
     WHERE r.company_id = ${companyId}
       ${f.accountId ? sql`AND r.account_id = ${f.accountId}` : sql``}
       ${f.id ? sql`AND r.id = ${f.id}` : sql``}
     ORDER BY a.code, r.month DESC LIMIT 1000`);
  return rows.map((r) => ({ ...r, lockedAt: r.lockedAt ? new Date(r.lockedAt) : null }));
}

export async function lockReconciliation(tx: Tx, companyId: string, id: string): Promise<ReconciliationRow | undefined> {
  const [row] = await tx.select().from(bankReconciliations)
    .where(and(eq(bankReconciliations.companyId, companyId), eq(bankReconciliations.id, id))).for('update');
  return row;
}

/** The reconciliation just before `month` for the account (any status). */
export async function previousReconciliation(q: Queryable, accountId: string, month: string) {
  const { rows } = await q.execute<{ id: string; statementClosing: string; status: string }>(sql`
    SELECT id::text AS id, statement_closing::text AS "statementClosing", status FROM fin.bank_reconciliations
     WHERE account_id = ${accountId} AND month < ${month}::date ORDER BY month DESC LIMIT 1`);
  return rows[0];
}

export async function insertReconciliation(tx: Tx, v: typeof bankReconciliations.$inferInsert): Promise<string> {
  const [row] = await tx.insert(bankReconciliations).values(v).returning({ id: bankReconciliations.id });
  if (!row) throw new Error('reconciliation insert returned no row');
  return row.id;
}

export async function updateReconciliation(tx: Tx, id: string, v: { statementOpening: string; statementClosing: string; notes: string | null }) {
  await tx.update(bankReconciliations).set(v).where(eq(bankReconciliations.id, id));
}

/** fin.bank_rec_figures: the database's own figures (the lock check uses the same function). */
export async function recFigures(q: Queryable, accountId: string, month: string) {
  const { rows } = await q.execute<{ bookBalance: string; unclearedBook: string; unclearedStatement: string; monthStatement: string }>(sql`
    SELECT book_balance::numeric(18,2)::text AS "bookBalance", uncleared_book::numeric(18,2)::text AS "unclearedBook",
           uncleared_statement::numeric(18,2)::text AS "unclearedStatement", month_statement::numeric(18,2)::text AS "monthStatement"
      FROM fin.bank_rec_figures(${accountId}, ${month}::date)`);
  return rows[0]!;
}

/** Ids of the statement / journal lines cleared (in an active match dated on or before `asOf`). */
export async function clearedAsOf(q: Queryable, accountId: string, asOf: string) {
  const { rows } = await q.execute<{ statementLineId: string | null; journalLineId: string | null }>(sql`
    SELECT ml.statement_line_id::text AS "statementLineId", ml.journal_line_id::text AS "journalLineId"
      FROM fin.bank_match_lines ml JOIN fin.bank_matches m ON m.id = ml.match_id
     WHERE m.account_id = ${accountId} AND m.status = 'ACTIVE' AND ml.is_active AND m.match_date <= ${asOf}::date`);
  return {
    statement: new Set(rows.flatMap((r) => (r.statementLineId ? [r.statementLineId] : []))),
    journal: new Set(rows.flatMap((r) => (r.journalLineId ? [r.journalLineId] : []))),
  };
}

export async function matchesByIds(q: Queryable, ids: string[]) {
  if (ids.length === 0) return [];
  return q.select().from(bankMatches).where(inArray(bankMatches.id, ids));
}

export async function accountOfStatementLine(q: Queryable, companyId: string, id: string): Promise<string | undefined> {
  const [row] = await q.select({ accountId: bankStatementLines.accountId }).from(bankStatementLines)
    .where(and(eq(bankStatementLines.companyId, companyId), eq(bankStatementLines.id, id)));
  return row?.accountId;
}
