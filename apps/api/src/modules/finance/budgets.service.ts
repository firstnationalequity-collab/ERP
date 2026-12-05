// Requisition budgets (PRC-04, owner 2026-12-04; 0106). The Finance Manager (fin.budget.manage) keeps one amount per
// requesting department, GL account and OPEN fiscal period; the amount (and notes) may change, the key never does.
// Committed and remaining come from fin.budget_committed (0106: requisitions in force). Procurement locks budgets
// through lockBudgets() while it submits a requisition. The database re-checks every rule (fin.guard_budgets).
import { Decimal } from 'decimal.js';
import { RequestingDepartment, type BudgetDto, type BudgetQuery, type CreateBudgetRequest, type UpdateBudgetRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';
import { periodById } from '../../core/settings/periods.service';
import { findAccount } from './finance.repo';
import { accountCodes } from './assets.repo';
import * as repo from './budgets.repo';

const MANAGE = 'fin.budget.manage';

async function toDtos(q: Queryable, rows: repo.BudgetListRow[]): Promise<BudgetDto[]> {
  const [committed, names] = await Promise.all([repo.budgetCommitments(q, rows.map((r) => r.id)), userNames(q, rows.map((r) => r.updatedBy))]);
  return rows.map((r) => {
    const used = committed.get(r.id) ?? '0.00';
    return {
      id: r.id,
      fiscalPeriodId: r.fiscalPeriodId,
      periodName: r.periodName,
      periodStatus: r.periodStatus,
      department: RequestingDepartment.find((d) => d === r.department) ?? 'Procurement',
      accountId: r.accountId,
      accountCode: r.accountCode,
      accountName: r.accountName,
      amount: new Decimal(r.amount).toFixed(2),
      committed: new Decimal(used).toFixed(2),
      remaining: new Decimal(r.amount).minus(used).toFixed(2),
      notes: r.notes,
      updatedBy: names.get(r.updatedBy) ?? '',
      updatedAt: r.updatedAt.toISOString(),
    };
  });
}

export async function listBudgets(auth: AuthContext, query: BudgetQuery): Promise<BudgetDto[]> {
  return toDtos(db, await repo.listBudgets(db, auth.companyId, query));
}

async function getBudget(auth: AuthContext, id: string): Promise<BudgetDto> {
  const [dto] = await toDtos(db, await repo.listBudgets(db, auth.companyId, { id }));
  if (!dto) throw new AppError('NOT_FOUND', 'Budget not found');
  return dto;
}

function assertManager(auth: AuthContext): void {
  if (!auth.permissions.has(MANAGE)) throw new AppError('FORBIDDEN', 'Budgets are kept by Finance (fin.budget.manage)');
}

async function assertOpenPeriod(q: Queryable, companyId: string, periodId: string): Promise<void> {
  const period = await periodById(q, companyId, periodId);
  if (!period) throw new AppError('VALIDATION_FAILED', 'Fiscal period not found', { field: 'fiscalPeriodId' });
  if (period.status !== 'OPEN') throw new AppError('PERIOD_CLOSED', `Period ${period.name} is closed; its budgets no longer change`);
}

const money = (v: string) => new Decimal(v).toFixed(2);

export async function createBudget(auth: AuthContext, input: CreateBudgetRequest): Promise<BudgetDto> {
  assertManager(auth);
  const id = await withTransaction(txContext(auth, 'set requisition budget'), async (tx) => {
    await assertOpenPeriod(tx, auth.companyId, input.fiscalPeriodId);
    const account = await findAccount(tx, auth.companyId, input.accountId);
    if (!account || !account.isActive || !account.isPostable) {
      throw new AppError('VALIDATION_FAILED', 'Choose an active postable account', { field: 'accountId' });
    }
    if (await repo.findByKey(tx, auth.companyId, input)) {
      throw new AppError('ALREADY_EXISTS', 'This department already has a budget for the account in the period: change its amount');
    }
    return repo.insertBudget(tx, {
      fiscalPeriodId: input.fiscalPeriodId, department: input.department, accountId: input.accountId,
      amount: money(input.amount), notes: input.notes?.trim() || null,
    });
  });
  return getBudget(auth, id);
}

export async function updateBudget(auth: AuthContext, id: string, input: UpdateBudgetRequest): Promise<BudgetDto> {
  assertManager(auth);
  await withTransaction(txContext(auth, 'change requisition budget'), async (tx) => {
    const budget = await repo.findBudget(tx, auth.companyId, id, true);
    if (!budget) throw new AppError('NOT_FOUND', 'Budget not found');
    await assertOpenPeriod(tx, auth.companyId, budget.fiscalPeriodId);
    await repo.updateBudget(tx, id, { amount: money(input.amount), notes: input.notes?.trim() || null });
  });
  return getBudget(auth, id);
}

/** For procurement, inside the submission transaction: lock the budgets a requisition draws on (id order). */
export async function lockBudgets(tx: Tx, companyId: string, ids: string[]): Promise<void> {
  await repo.lockBudgets(tx, companyId, [...new Set(ids)].sort((a, b) => Number(a) - Number(b)));
}

/** For procurement: account code and name of each account a requisition draws on. */
export async function accountNames(q: Queryable, ids: string[]): Promise<Map<string, { code: string; name: string }>> {
  return accountCodes(q, ids);
}
