// Requisitions pass department approval before they become SUBMITTED and can be used to order.
import {
  PurchaseRequisitionStatus,
  RequestingDepartment,
  purchaseRequisitionRule,
  type ConvertPrRequest,
  type AuthorizePrExcessRequest,
  type CreatePrRequest,
  type Page,
  type PoDto,
  type PrDto,
  type RequisitionBudgetLine,
  type RequisitionBudgetStatus,
  type PurchListQuery,
  type UpdatePrRequest,
} from '@albert/shared';
import { Decimal } from 'decimal.js';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { assertPurchItems, purchItems } from '../masters/purch-refs.service';
import { createPoInTx, getPo } from './orders.service';
import * as repo from './procurement.repo';
import { userNames } from '../../core/access/access.service';
import { allowBulkFgPurchase } from './procurement.settings';
import { approvedStockQuantities, latestLotCosts } from '../../engines/inventory';
import { accountNames, lockBudgets } from '../finance/budgets.service';
import { periodById } from '../../core/settings/periods.service';
import { cancelApproval, getApproval, isApproverOf, latestApprovalIds, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';

export const PR_TABLE = 'purch.purchase_requisitions';
const PR_APPROVAL = 'PURCHASE_REQUISITION';

export const RequisitionMoves = defineTransitions<PurchaseRequisitionStatus>({
  entityTable: PR_TABLE,
  statuses: PurchaseRequisitionStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'purch.pr.manage' },
    { from: 'DRAFT', to: 'PENDING_APPROVAL', permission: 'purch.pr.manage' },
    { from: 'PENDING_APPROVAL', to: 'SUBMITTED', permission: 'purch.pr.approve' },
    { from: 'PENDING_APPROVAL', to: 'DRAFT', permission: 'purch.pr.approve', reasonRequired: true },
    { from: 'PENDING_APPROVAL', to: 'CANCELLED', permission: 'purch.pr.manage', reasonRequired: true },
    { from: 'SUBMITTED', to: 'CONVERTED', permission: 'purch.po.manage' },
    // Owner 2026-11-25 (answer 4): cancelling a PO frees its lines; the requisition is open again.
    { from: 'CONVERTED', to: 'SUBMITTED', permission: 'purch.po.manage', reasonRequired: true },
    { from: 'DRAFT', to: 'CANCELLED', permission: 'purch.pr.manage', reasonRequired: true },
    { from: 'SUBMITTED', to: 'CANCELLED', permission: 'purch.pr.manage', reasonRequired: true },
  ],
});

registerApprovalHandler(PR_APPROVAL, {
  async assertMayApprove(tx, approval, actor) {
    const pr = await lockPr(tx, actor.companyId, approval.docId);
    if (pr.createdBy === actor.userId) {
      throw new AppError('SEGREGATION_OF_DUTIES', 'The creator cannot approve the purchase requisition');
    }
    const lines = await repo.prLinesOf(tx, [pr.id]);
    await assertPurchItems(tx, actor.companyId, lines.map((l) => l.itemId), { allowBulkFg: await allowBulkFgPurchase(tx, actor.companyId) });
  },
  async onApproved(tx, approval, actor) {
    await transition(tx, RequisitionMoves, { entityId: approval.docId, to: 'SUBMITTED', actor });
  },
  async onRejected(tx, approval, actor, reason) {
    await transition(tx, RequisitionMoves, { entityId: approval.docId, to: 'DRAFT', actor, reason });
  },
});

/**
 * Owner 2026-11-25 (answer 4): a PO cancelled before any receipt frees its requisition lines. Each PO line keeps
 * the link as released_pr_line_id (history); a CONVERTED requisition goes back to SUBMITTED. Called by cancelPo
 * inside its transaction, after the PO is CANCELLED (0025 allows the change only then).
 */
export async function freePrLinesOfCancelledPo(tx: Tx, auth: AuthContext, poId: string, poDocNo: string): Promise<void> {
  const prIds = await repo.freePrLinks(tx, poId);
  await refreshRequisitionCoverage(tx, auth, prIds, `Purchase order ${poDocNo} cancelled: its lines may be ordered again`);
}

export async function refreshRequisitionCoverage(tx: Tx, auth: AuthContext, prIds: string[], reason: string): Promise<void> {
  for (const prId of prIds) {
    const pr = await lockPr(tx, auth.companyId, prId);
    const complete = await repo.unorderedPrLineCount(tx, prId) === 0;
    if (pr.status === 'CONVERTED' && !complete) await transition(tx, RequisitionMoves, { entityId: prId, to: 'SUBMITTED', actor: auth, reason });
    if (pr.status === 'SUBMITTED' && complete) await transition(tx, RequisitionMoves, { entityId: prId, to: 'CONVERTED', actor: auth });
  }
}

// ---------------------------------------------------------------- reading

async function toDtos(q: Queryable, companyId: string, rows: repo.PrRow[]): Promise<PrDto[]> {
  const lines = await repo.prLinesOf(q, rows.map((r) => r.id));
  const [items, names, orders, approvalIds, orderQuantities] = await Promise.all([
    purchItems(q, companyId, lines.map((l) => l.itemId)),
    userNames(q, rows.map((r) => r.createdBy)),
    repo.ordersOfPrLines(q, lines.map((l) => l.id)),
    latestApprovalIds(q, companyId, PR_TABLE, rows.map((r) => r.id)),
    repo.requisitionLineQuantities(q, lines.map((l) => l.id)),
  ]);
  return rows.map((r) => ({
    id: r.id,
    docNo: r.docNo,
    prDate: r.prDate,
    requiredBy: r.requiredBy,
    department: r.department,
    notes: r.notes,
    status: r.status,
    approvalId: approvalIds.get(r.id) ?? null,
    overBudget: r.overBudget,
    createdBy: r.createdBy,
    createdByName: names.get(r.createdBy) ?? '',
    createdAt: r.createdAt.toISOString(),
    lines: lines
      .filter((l) => l.prId === r.id)
      .map((l) => {
        const it = items.get(l.itemId);
        const po = orders.get(l.id);
        const { ordered, excess } = orderQuantities.get(l.id)!;
        return {
          id: l.id,
          lineNo: l.lineNo,
          itemId: l.itemId,
          itemCode: it?.code ?? '',
          itemName: it?.name ?? '',
          itemType: it?.type ?? '',
          uomCode: it?.uomCode ?? '',
          qty: l.qty,
          approvedStockQty: l.approvedStockQty,
          openPoQty: l.openPoQty,
          orderedQty: new Decimal(ordered).toFixed(4),
          authorizedExcessQty: new Decimal(excess).toFixed(4),
          estUnitCost: l.estUnitCost,
          estValue: l.estUnitCost === null ? null : new Decimal(l.qty).times(l.estUnitCost).toDecimalPlaces(2).toFixed(2),
          availableToOrder: Decimal.max(0, new Decimal(l.qty).plus(excess).minus(ordered)).toFixed(4),
          notes: l.notes,
          poId: po?.poId ?? null,
          poDocNo: po?.poDocNo ?? null,
        };
      }),
  }));
}

export async function listPrs(auth: AuthContext, query: PurchListQuery): Promise<Page<PrDto>> {
  const { rows, total } = await repo.listPrs(
    db,
    auth.companyId,
    { status: query.status, search: query.search },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { items: await toDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getPr(auth: AuthContext, id: string): Promise<PrDto> {
  const row = await repo.findPr(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Purchase requisition not found');
  const [dto] = await toDtos(db, auth.companyId, [row]);
  if (!dto) throw new AppError('NOT_FOUND', 'Purchase requisition not found');
  if (!auth.permissions.has('purch.view')) {
    if (!dto.approvalId || !auth.permissions.has('purch.pr.approve')) {
      throw new AppError('NOT_FOUND', 'Purchase requisition not found');
    }
    await getApproval(auth, dto.approvalId);
  }
  const budget = await budgetLines(db, auth.companyId, id);
  // Owner 2026-12-04: the figures go to Finance (fin.view) and the requisition's approvers; everyone else sees the result.
  const seesFigures = auth.permissions.has('fin.view')
    || (auth.permissions.has('purch.pr.approve') && !!dto.approvalId && await isApproverOf(db, auth, dto.approvalId));
  return { ...dto, budgetStatus: budgetStatusOf(budget), ...(seesFigures ? { budget } : {}) };
}

// ---------------------------------------------------------------- writing

async function lockPr(tx: Tx, companyId: string, id: string): Promise<repo.PrRow> {
  const pr = await repo.findPr(tx, companyId, id, true);
  if (!pr) throw new AppError('NOT_FOUND', 'Purchase requisition not found');
  return pr;
}

async function quantities(q: Queryable, companyId: string, itemIds: string[]) {
  const distinct = [...new Set(itemIds)];
  const [stock, orders] = await Promise.all([
    approvedStockQuantities(q, companyId, distinct, companyToday()),
    repo.openOrderQuantities(q, companyId, distinct),
  ]);
  return distinct.map((itemId) => ({ itemId, approvedStockQty: stock.get(itemId) ?? '0.0000', openPoQty: orders.get(itemId) ?? '0.0000' }));
}

export function requisitionQuantities(auth: AuthContext, itemIds: string[]) {
  return quantities(db, auth.companyId, itemIds);
}

async function prepare(q: Queryable, auth: AuthContext, input: CreatePrRequest) {
  if (input.prDate > companyToday()) throw new AppError('VALIDATION_FAILED', 'The requisition date cannot be in the future', { field: 'prDate' });
  if (input.requiredBy && input.requiredBy < input.prDate) {
    throw new AppError('VALIDATION_FAILED', 'Required-by cannot be before the requisition date', { field: 'requiredBy' });
  }
  const itemIds = input.lines.map((l) => l.itemId);
  await assertPurchItems(q, auth.companyId, itemIds, { allowBulkFg: await allowBulkFgPurchase(q, auth.companyId) });
  const [snapshotRows, lotCosts] = await Promise.all([
    quantities(q, auth.companyId, itemIds),
    latestLotCosts(q, auth.companyId, [...new Set(itemIds)], input.prDate),
  ]);
  const snapshot = new Map(snapshotRows.map((row) => [row.itemId, row]));
  return {
    header: { prDate: input.prDate, requiredBy: input.requiredBy ?? null, department: input.department, notes: input.notes?.trim() || null },
    lines: input.lines.map((l, i) => ({
      ...snapshot.get(l.itemId)!, lineNo: i + 1, qty: new Decimal(l.qty).toFixed(4), notes: l.notes?.trim() || null,
      // PRC-04: the estimate entered, else the latest received lot's cost on the requisition date, else none.
      estUnitCost: l.estUnitCost ? new Decimal(l.estUnitCost).toFixed(6) : (lotCosts.get(l.itemId)?.unitCost ?? null),
    })),
  };
}

export async function createPr(auth: AuthContext, input: CreatePrRequest): Promise<PrDto> {
  const id = await withTransaction(txContext(auth, 'create purchase requisition'), (tx) => createPrInTx(tx, auth, input));
  return getPr(auth, id);
}

/** A DRAFT requisition inside the caller's transaction (also used by planning, 0107); returns its id. */
export async function createPrInTx(tx: Tx, auth: AuthContext, input: CreatePrRequest): Promise<string> {
  const { header, lines } = await prepare(tx, auth, input);
  const docNo = await nextDocNo(tx, 'PR', input.prDate);
  const prId = await repo.insertPr(tx, { ...header, docNo });
  await recordInitialStatus(tx, RequisitionMoves, { entityId: prId, to: 'DRAFT', actor: auth });
  await repo.replacePrLines(tx, prId, lines);
  return prId;
}

/** For planning (0107): per item, open purchase-order and open requisition quantities (base units). */
export function planningSupply(q: Queryable, companyId: string, itemIds: string[]) {
  return repo.planningSupply(q, companyId, [...new Set(itemIds)]);
}

/** For planning (0107): requisition numbers by id. */
export async function requisitionDocNos(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of [...new Set(ids)]) {
    const pr = await repo.findPr(q, companyId, id);
    if (pr) out.set(id, pr.docNo);
  }
  return out;
}

export async function updatePr(auth: AuthContext, id: string, input: UpdatePrRequest): Promise<PrDto> {
  await withTransaction(txContext(auth, 'edit purchase requisition'), async (tx) => {
    const pr = await lockPr(tx, auth.companyId, id);
    if (pr.status !== 'DRAFT') {
      throw new AppError('RECORD_LOCKED', `Requisition ${pr.docNo} is ${pr.status} and can no longer be edited`, { status: pr.status });
    }
    const { header, lines } = await prepare(tx, auth, input);
    await repo.updatePrHeader(tx, id, header);
    await repo.replacePrLines(tx, id, lines);
  });
  return getPr(auth, id);
}

export async function submitPr(auth: AuthContext, id: string): Promise<PrDto> {
  await withTransaction(txContext(auth, 'submit purchase requisition'), async (tx) => {
    const pr = await lockPr(tx, auth.companyId, id);
    if (pr.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', 'Only a DRAFT requisition can be submitted');
    const department = RequestingDepartment.find((value) => value === pr.department);
    if (!department) throw new AppError('VALIDATION_FAILED', 'Select a requesting department before submitting');
    const lines = await repo.prLinesOf(tx, [id]);
    await assertPurchItems(tx, auth.companyId, lines.map((l) => l.itemId), { allowBulkFg: await allowBulkFgPurchase(tx, auth.companyId) });
    // PRC-04: lock the budgets drawn on, then decide with the locks held (a concurrent submission waits and sees ours).
    await lockBudgets(tx, auth.companyId, (await repo.requisitionBudget(tx, id)).flatMap((b) => (b.budgetId ? [b.budgetId] : [])));
    const budget = await budgetLines(tx, auth.companyId, id);
    if (budget.some((b) => b.budgetId && b.unpriced > 0)) {
      throw new AppError('VALIDATION_FAILED', 'Enter an estimated unit cost on every line of a budgeted account before submitting');
    }
    const over = budget.some((b) => b.over);
    await startApproval(tx, auth, { docType: PR_APPROVAL, ruleDocType: purchaseRequisitionRule(department),
      addRulesOf: over ? [OVER_BUDGET_RULE] : undefined,
      docTable: PR_TABLE, docId: id, docNo: pr.docNo, value: { measure: 'NONE' } });
    await transition(tx, RequisitionMoves, { entityId: id, to: 'PENDING_APPROVAL', actor: auth, alsoSet: { over_budget: over ? 'true' : 'false' } });
  });
  return getPr(auth, id);
}

// ---------------------------------------------------------------- budget (PRC-04)

/** The extra approval rule an over-budget requisition takes (seeded: one Finance Manager step). */
const OVER_BUDGET_RULE = 'PURCHASE_REQUISITION_OVER_BUDGET';

const money2 = (v: string) => new Decimal(v).toFixed(2);

/** The result without figures: a missing cost blocks submission, then over, then within; no budget row = not budgeted. */
function budgetStatusOf(lines: RequisitionBudgetLine[]): RequisitionBudgetStatus {
  const budgeted = lines.filter((b) => b.budgetId);
  if (budgeted.some((b) => b.unpriced > 0)) return 'MISSING_COST';
  if (budgeted.some((b) => b.over)) return 'OVER_BUDGET';
  return budgeted.length > 0 ? 'WITHIN_BUDGET' : 'NOT_BUDGETED';
}

/** Per account of the requisition: budget, what other in-force requisitions committed, this one, remaining. */
async function budgetLines(q: Queryable, companyId: string, prId: string): Promise<RequisitionBudgetLine[]> {
  const rows = await repo.requisitionBudget(q, prId);
  if (rows.length === 0) return [];
  const periodId = rows.find((r) => r.periodId)?.periodId ?? null;
  const [names, period] = await Promise.all([
    accountNames(q, rows.map((r) => r.accountId)),
    periodId ? periodById(q, companyId, periodId) : Promise.resolve(undefined),
  ]);
  return rows.map((r) => {
    const remaining = r.budgetId && r.budget !== null
      ? new Decimal(r.budget).minus(r.committed).minus(r.requested) : null;
    return {
      accountId: r.accountId,
      accountCode: names.get(r.accountId)?.code ?? '',
      accountName: names.get(r.accountId)?.name ?? '',
      budgetId: r.budgetId,
      periodName: period?.name ?? null,
      budget: r.budgetId && r.budget !== null ? money2(r.budget) : null,
      committed: money2(r.committed),
      requested: money2(r.requested),
      remaining: remaining ? remaining.toFixed(2) : null,
      over: remaining ? remaining.isNegative() : false,
      unpriced: r.unpriced,
    };
  });
}


export async function cancelPr(auth: AuthContext, id: string, reason: string): Promise<PrDto> {
  await withTransaction(txContext(auth, `cancel purchase requisition: ${reason}`), async (tx) => {
    await cancelApproval(tx, auth, PR_TABLE, id, reason);
    const pr = await lockPr(tx, auth.companyId, id);
    const lines = await repo.prLinesOf(tx, [id]);
    if ((await repo.ordersOfPrLines(tx, lines.map((l) => l.id))).size > 0) {
      throw new AppError('INVALID_TRANSITION', `Requisition ${pr.docNo} is already partly on a purchase order`);
    }
    await transition(tx, RequisitionMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
  });
  return getPr(auth, id);
}

export async function authorizeExcess(auth: AuthContext, prId: string, lineId: string, input: AuthorizePrExcessRequest, meta: RequestMeta) {
  if (!auth.permissions.has('purch.po.authorize_excess')) throw new AppError('FORBIDDEN', 'Purchase Manager authorization required');
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Excess authorization requires an APPROVED signature');
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const pr = await lockPr(tx, auth.companyId, prId);
    if (!['SUBMITTED','CONVERTED'].includes(pr.status)) throw new AppError('INVALID_TRANSITION', 'Only an approved requisition can authorize excess');
    if (pr.createdBy === auth.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'Requisition creator cannot authorize excess');
    if (!(await repo.prLinesOf(tx, [prId])).some((line) => line.id === lineId)) throw new AppError('NOT_FOUND', 'Requisition line not found');
    const signature = await recordSignature(tx, proof, { table: 'purch.pr_lines', id: lineId }, ['APPROVED']);
    await repo.addExcessAuthorization(tx, { prLineId: lineId, qty: input.qty, esignId: signature.id, reason: input.signature.reason });
  });
  return getPr(auth, prId);
}

/** Order chosen lines of a SUBMITTED requisition on a new DRAFT PO; CONVERTED once every line is ordered. */
export async function convertPr(auth: AuthContext, id: string, input: ConvertPrRequest): Promise<PoDto> {
  const poId = await withTransaction(txContext(auth, 'convert purchase requisition'), (tx) => convertPrInTx(tx, auth, id, input));
  return getPo(auth, poId);
}

export async function convertPrInTx(tx: Tx, auth: AuthContext, id: string, input: ConvertPrRequest): Promise<string> {
  const { lines: picked, ...header } = input;
  const pr = await lockPr(tx, auth.companyId, id);
  if (!['SUBMITTED','CONVERTED'].includes(pr.status)) {
    throw new AppError('INVALID_TRANSITION', `Requisition ${pr.docNo} is ${pr.status}; department approval is required`);
  }
  const prLines = new Map((await repo.prLinesOf(tx, [id])).map((l) => [l.id, l]));
  const ids = picked.map((p) => p.prLineId);
  if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', 'A requisition line is picked twice');
  const foreign = ids.filter((x) => !prLines.has(x));
  if (foreign.length > 0) throw new AppError('VALIDATION_FAILED', 'Lines do not belong to this requisition', { prLineIds: foreign });
  const quantities = await repo.requisitionLineQuantities(tx, ids);
  const newPo = await createPoInTx(
    tx,
    auth,
    header,
    picked.map((p) => {
      const l = prLines.get(p.prLineId);
      if (!l) throw new AppError('VALIDATION_FAILED', 'Line not found');
      const { ordered, excess } = quantities.get(l.id)!;
      const remaining = new Decimal(l.qty).plus(excess).minus(ordered);
      const qty = p.qty ?? remaining.toFixed(4);
      if (remaining.lte(0) || new Decimal(qty).gt(remaining)) {
        throw new AppError('INVALID_TRANSITION', 'Ordered quantity exceeds requisition and authorized excess', { prLineId: l.id });
      }
      return { itemId: l.itemId, qty, unitPrice: p.unitPrice, notes: l.notes, prLineId: l.id };
    }),
  );
  await refreshRequisitionCoverage(tx, auth, [id], 'Purchase order quantities changed');
  return newPo;
}
