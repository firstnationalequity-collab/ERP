// Queries for fin.budgets (0106, PRC-04). No business rules here: see budgets.service.ts.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { budgets } from '../../db/schema/fin';

export type BudgetRow = typeof budgets.$inferSelect;

export type BudgetListRow = BudgetRow & {
  periodName: string;
  periodStatus: string;
  periodStart: string;
  accountCode: string;
  accountName: string;
};

export async function listBudgets(q: Queryable, companyId: string, filters: { fiscalPeriodId?: string; department?: string; id?: string }) {
  const { rows } = await q.execute<BudgetListRow>(sql`
    SELECT b.id::text AS "id", b.company_id::text AS "companyId", b.fiscal_period_id::text AS "fiscalPeriodId",
           b.department AS "department", b.account_id::text AS "accountId", b.amount::text AS "amount", b.notes AS "notes",
           b.created_at AS "createdAt", b.created_by::text AS "createdBy", b.updated_at AS "updatedAt", b.updated_by::text AS "updatedBy",
           p.name AS "periodName", p.status AS "periodStatus", p.start_date::text AS "periodStart",
           a.code AS "accountCode", a.name AS "accountName"
      FROM fin.budgets b
      JOIN core.fiscal_periods p ON p.id = b.fiscal_period_id
      JOIN fin.accounts a ON a.id = b.account_id
     WHERE b.company_id = ${companyId}
       ${filters.fiscalPeriodId ? sql`AND b.fiscal_period_id = ${filters.fiscalPeriodId}` : sql``}
       ${filters.department ? sql`AND b.department = ${filters.department}` : sql``}
       ${filters.id ? sql`AND b.id = ${filters.id}` : sql``}
     ORDER BY p.start_date DESC, b.department, a.code
     LIMIT 2000`);
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt) }));
}

export async function findBudget(q: Queryable, companyId: string, id: string, lock = false): Promise<BudgetRow | undefined> {
  const query = q.select().from(budgets).where(and(eq(budgets.companyId, companyId), eq(budgets.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function findByKey(q: Queryable, companyId: string, key: { fiscalPeriodId: string; department: string; accountId: string }) {
  const [row] = await q.select().from(budgets).where(and(eq(budgets.companyId, companyId), eq(budgets.fiscalPeriodId, key.fiscalPeriodId),
    eq(budgets.department, key.department), eq(budgets.accountId, key.accountId)));
  return row;
}

/** Lock budget rows in id order (requisition submission; 0106 locks the same rows in the same order). */
export async function lockBudgets(tx: Tx, companyId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.select({ id: budgets.id }).from(budgets)
    .where(and(eq(budgets.companyId, companyId), inArray(budgets.id, ids))).orderBy(budgets.id).for('update');
}

export async function insertBudget(tx: Tx, v: typeof budgets.$inferInsert): Promise<string> {
  const [row] = await tx.insert(budgets).values(v).returning({ id: budgets.id });
  if (!row) throw new Error('budget insert returned no row');
  return row.id;
}

export async function updateBudget(tx: Tx, id: string, v: { amount: string; notes: string | null }): Promise<void> {
  await tx.update(budgets).set(v).where(eq(budgets.id, id));
}

/** What the department's in-force requisitions have committed against each budget (fin.budget_committed, 0106). */
export async function budgetCommitments(q: Queryable, budgetIds: string[]): Promise<Map<string, string>> {
  if (budgetIds.length === 0) return new Map();
  const { rows } = await q.execute<{ id: string; committed: string }>(sql`
    SELECT b.id::text AS id, fin.budget_committed(b.id)::numeric(18,2)::text AS committed
      FROM unnest(${`{${budgetIds.join(',')}}`}::bigint[]) AS b(id)`);
  return new Map(rows.map((r) => [r.id, r.committed]));
}
