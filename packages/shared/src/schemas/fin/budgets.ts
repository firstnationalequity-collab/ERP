// Requisition budgets (/api/v1/fin/budgets; PRC-04, owner 2026-12-04; 0106). The Finance Manager (fin.budget.manage)
// keeps an amount per requesting department, GL account and fiscal period. Requisitions commit their estimated value
// (qty × estimated unit cost) against the budget of their department, the account of each item's category and the
// period of the requisition date; an over-budget requisition gets a Finance approval step. Money as strings (rule 10).
import { z } from 'zod';
import { RequestingDepartment } from '../../enums';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');

/** Budget amount, PKR NUMERIC(18,2), zero or more. */
const amount = decimalString(16, 2, 'Budget amount');
const notes = z.string().trim().min(1).max(500).nullable().optional();

export const CreateBudgetRequest = z
  .object({ fiscalPeriodId: id, department: z.enum(RequestingDepartment), accountId: id, amount, notes })
  .strict();
export type CreateBudgetRequest = z.infer<typeof CreateBudgetRequest>;

/** A budget keeps its period, department and account; only the amount and notes change. */
export const UpdateBudgetRequest = z.object({ amount, notes }).strict();
export type UpdateBudgetRequest = z.infer<typeof UpdateBudgetRequest>;

export const BudgetQuery = z.object({ fiscalPeriodId: id.optional(), department: z.enum(RequestingDepartment).optional() }).strict();
export type BudgetQuery = z.infer<typeof BudgetQuery>;

export interface BudgetDto {
  id: string;
  fiscalPeriodId: string;
  periodName: string;
  periodStatus: string;
  department: RequestingDepartment;
  accountId: string;
  accountCode: string;
  accountName: string;
  amount: string;
  /** Estimated value of the department's requisitions PENDING_APPROVAL, SUBMITTED or CONVERTED in the period. */
  committed: string;
  remaining: string;
  notes: string | null;
  updatedBy: string;
  updatedAt: string;
}

/** One budgeted (or unbudgeted) account of a requisition, as shown on the requisition. */
export interface RequisitionBudgetLine {
  accountId: string;
  accountCode: string;
  accountName: string;
  /** NULL: no budget for this department, account and period (not budget-controlled). */
  budgetId: string | null;
  periodName: string | null;
  budget: string | null;
  /** Other in-force requisitions of the department in the period and account. */
  committed: string;
  /** This requisition's estimated value on the account. */
  requested: string;
  /** budget − committed − requested (negative = over budget); NULL when not budgeted. */
  remaining: string | null;
  over: boolean;
  /** Lines of this account without an estimated unit cost. */
  unpriced: number;
}

/**
 * The budget result every reader of a requisition sees (owner 2026-12-04): figures go only to fin.view holders and the
 * requisition's approvers. MISSING_COST: a line of a budgeted account has no estimated unit cost (cannot be submitted).
 */
export const RequisitionBudgetStatus = ['WITHIN_BUDGET', 'OVER_BUDGET', 'NOT_BUDGETED', 'MISSING_COST'] as const;
export type RequisitionBudgetStatus = (typeof RequisitionBudgetStatus)[number];
