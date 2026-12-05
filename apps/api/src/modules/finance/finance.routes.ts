// /api/v1/fin/* — mounted behind authenticate + requireCurrentPassword (app.ts).
// Finance masters (M2 task 4): reads need fin.view or master.view; writes need fin.master.manage.
// Journals (M2 task 7): read only, fin.view.
// Activation is an action endpoint (POST /:id/activate | /deactivate), never PATCH.
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  AssetCategoryRequest,
  BudgetQuery,
  AddStatementLinesRequest,
  AutoMatchRequest,
  BankLinesQuery,
  CreateReconciliationRequest,
  LockReconciliationRequest,
  ManualMatchRequest,
  ReconciliationQuery,
  UndoMatchRequest,
  UpdateReconciliationRequest,
  VoidStatementLineRequest,
  CreateBudgetRequest,
  UpdateBudgetRequest,
  CapitaliseAssetRequest,
  DepreciationRunListQuery,
  DepreciationRunRequest,
  DisposeAssetRequest,
  FixedAssetListQuery,
  FixedAssetRequest,
  ReverseDepreciationRunRequest,
  ArCancel,
  FbrListQuery,
  ArReportQuery,
  ArReverse,
  CreateArCredit,
  CreateArInvoice,
  CreateArReceipt,
  type ArKind,
  CostRateQuery,
  CreateAccountRequest,
  CreateCostRateRequest,
  MapInventoryAccountRequest,
  CreateCostCenterRequest,
  CreatePostingRuleRequest,
  DeactivateRequest,
  ExchangeRateQuery,
  FinListQuery,
  JournalListQuery,
  JournalImpactQuery,
  FinanceReport,
  FinanceReportQuery,
  CreateManualJournal,
  ReverseManualJournal,
  CancelManualJournal,
  ReconcileFbrRequest,
  MasterActionRequest,
  SetExchangeRateRequest,
  UpdateAccountRequest,
  UpdateCostCenterRequest,
  UpdateCostRateRequest,
  UpdatePostingRuleRequest,
  type PermissionKey,
} from '@albert/shared';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf, requestMeta } from '../../core/auth/middleware';
import * as assets from './assets.service';
import type { ActiveFlagTable } from './finance.repo';
import * as journals from './journals.service';
import { financialReport } from './reports.service';
import { stockReport } from './stock-reports.service';
import { assetReport } from './assets-reports.service';
import { inventoryReportLots } from '../../engines/inventory';
import { findReportBatches } from '../production/batch-costs.service';
import { db } from '../../db/client';
import { AppError } from '../../core/errors';
import * as svc from './masters.service';
import * as rates from './rates.service';
import * as costRates from './cost-rates.service';
import * as budgets from './budgets.service';
import * as bank from './bank.service';
import * as inventoryAccounts from './inventory-accounts.service';
import * as ar from './ar.service';
import { fbrRuntime } from './fbr-client';
import { listFbr, reconcileFbr, retryFbr } from './fbr.service';
import { ensureCurrentPdf, pdfManifest } from './ar-pdf-versions.service';
import * as arReports from './ar-reports.service';
import { idempotent } from '../../core/idempotency/idempotency';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const listQuery = (req: Request) => FinListQuery.parse(req.query);
const READ = requireAnyPermission('fin.view', 'master.view');
const MANAGE: PermissionKey = 'fin.master.manage';

export const financeRouter = Router();
const r = financeRouter;

function activeFlagRoutes(resource: ActiveFlagTable): void {
  r.post(
    `/${resource}/:id/activate`,
    requirePermission(MANAGE),
    asyncHandler(async (req, res) => {
      const { reason } = MasterActionRequest.parse(req.body ?? {});
      await svc.setFinanceMasterActive(authOf(req), resource, idOf(req), true, reason);
      res.status(204).end();
    }),
  );
  r.post(
    `/${resource}/:id/deactivate`,
    requirePermission(MANAGE),
    asyncHandler(async (req, res) => {
      const { reason } = DeactivateRequest.parse(req.body ?? {});
      await svc.setFinanceMasterActive(authOf(req), resource, idOf(req), false, reason);
      res.status(204).end();
    }),
  );
}

// ---------------------------------------------------------------- chart of accounts
r.get('/accounts', READ, asyncHandler(async (req, res) => { res.json(await svc.listAccounts(authOf(req), listQuery(req))); }));
r.get('/accounts/:id', READ, asyncHandler(async (req, res) => { res.json(await svc.getAccount(authOf(req), idOf(req))); }));
r.post('/accounts', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.status(201).json(await svc.createAccount(authOf(req), CreateAccountRequest.parse(req.body)));
}));
r.patch('/accounts/:id', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.json(await svc.updateAccount(authOf(req), idOf(req), UpdateAccountRequest.parse(req.body)));
}));
activeFlagRoutes('accounts');

// ---------------------------------------------------------------- cost centres
r.get('/cost-centers', READ, asyncHandler(async (req, res) => { res.json(await svc.listCostCenters(authOf(req), listQuery(req))); }));
r.get('/cost-centers/:id', READ, asyncHandler(async (req, res) => { res.json(await svc.getCostCenter(authOf(req), idOf(req))); }));
r.post('/cost-centers', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.status(201).json(await svc.createCostCenter(authOf(req), CreateCostCenterRequest.parse(req.body)));
}));
r.patch('/cost-centers/:id', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.json(await svc.updateCostCenter(authOf(req), idOf(req), UpdateCostCenterRequest.parse(req.body)));
}));
activeFlagRoutes('cost-centers');

// ---------------------------------------------------------------- posting rules
r.get('/posting-rules', READ, asyncHandler(async (req, res) => { res.json(await svc.listPostingRules(authOf(req), listQuery(req))); }));
r.get('/posting-rules/:id', READ, asyncHandler(async (req, res) => { res.json(await svc.getPostingRule(authOf(req), idOf(req))); }));
r.post('/posting-rules', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.status(201).json(await svc.createPostingRule(authOf(req), CreatePostingRuleRequest.parse(req.body)));
}));
r.patch('/posting-rules/:id', requirePermission(MANAGE), asyncHandler(async (req, res) => {
  res.json(await svc.updatePostingRule(authOf(req), idOf(req), UpdatePostingRuleRequest.parse(req.body)));
}));
activeFlagRoutes('posting-rules');

// ---------------------------------------------------------------- journals (read only; M2 task 7)
// Written only by engines/posting inside the business transaction; reads need fin.view.
const VIEW_JOURNALS = requirePermission('fin.view');
r.get('/journals', VIEW_JOURNALS, asyncHandler(async (req, res) => {
  res.json(await journals.listJournals(authOf(req), JournalListQuery.parse(req.query)));
}));
r.get('/journals/impact', VIEW_JOURNALS, asyncHandler(async (req, res) => {
  res.json(await journals.documentImpact(authOf(req), JournalImpactQuery.parse(req.query)));
}));
r.get('/journals/:id', VIEW_JOURNALS, asyncHandler(async (req, res) => { res.json(await journals.getJournal(authOf(req), idOf(req))); }));
r.get('/reports/:report', requirePermission('fin.report.view'), asyncHandler(async (req, res) => {
  const report = FinanceReport.parse(req.params.report);
  const query = FinanceReportQuery.parse(req.query);
  if (report === 'inventory-valuation' || report === 'stock-ledger' || report === 'batch-cost') {
    res.json(await stockReport(authOf(req), report, query));
    return;
  }
  if (report === 'fixed-asset-register' || report === 'depreciation-schedule') {
    res.json(await assetReport(authOf(req), report, query));
    return;
  }
  res.json(await financialReport(authOf(req), report, query));
}));

const reportList = z.object({
  search: z.string().trim().max(100).optional(),
  itemId: z.string().regex(/^[1-9]\d{0,17}$/).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
for (const resource of ['report-lots', 'report-batches'] as const) {
  const permission = requirePermission(resource === 'report-batches' ? 'fin.costing.view' : 'fin.report.view');
  r.get(`/${resource}`, permission, asyncHandler(async (req, res) => {
    const auth = authOf(req);
    const { page, pageSize, ...filters } = reportList.parse(req.query);
    const input = { ...filters, offset: (page - 1) * pageSize, limit: pageSize };
    const rows = resource === 'report-batches' ? await findReportBatches(db, auth, input) : await inventoryReportLots(db, auth.companyId, input);
    res.json({ page, pageSize, total: rows[0]?.total ?? 0, items: rows.map(({ id, code, name }) => ({ id, code, name })) });
  }));
  r.get(`/${resource}/:id`, permission, asyncHandler(async (req, res) => {
    const auth = authOf(req);
    const input = { id: idOf(req) };
    const [row] = resource === 'report-batches' ? await findReportBatches(db, auth, input) : await inventoryReportLots(db, auth.companyId, input);
    if (!row) throw new AppError('NOT_FOUND', 'Report reference not found');
    res.json({ id: row.id, code: row.code, name: row.name });
  }));
}

const MANAGE_JOURNALS = requirePermission('fin.journal.manage');
r.post('/manual-journals', MANAGE_JOURNALS, asyncHandler(async (req, res) => {
  res.status(201).json(await journals.create(authOf(req), CreateManualJournal.parse(req.body)));
}));
r.post('/manual-journals/:id/submit', MANAGE_JOURNALS, asyncHandler(async (req, res) => {
  res.json(await journals.submit(authOf(req), idOf(req)));
}));
r.post('/manual-journals/:id/post', MANAGE_JOURNALS, idempotent(), asyncHandler(async (req, res) => {
  res.json(await journals.post(authOf(req), idOf(req)));
}));
// Owner 03-12-2026 (0071): the creator (fin.journal.manage) or the Finance Manager (fin.journal.approve) cancels a DRAFT.
r.post('/manual-journals/:id/cancel', requireAnyPermission('fin.journal.manage', 'fin.journal.approve'), asyncHandler(async (req, res) => {
  res.json(await journals.cancel(authOf(req), idOf(req), CancelManualJournal.parse(req.body)));
}));
r.post('/manual-journals/:id/reverse',requirePermission('fin.journal.reverse'), idempotent(), asyncHandler(async (req, res) => {
  res.json(await journals.reverse(authOf(req), idOf(req), ReverseManualJournal.parse(req.body), signMeta(req)));
}));

// ---------------------------------------------------------------- exchange rates (owner 2026-11-25, Q4)
// Read by Finance and Procurement; kept by the Finance Manager (fin.rate.manage).
r.get('/exchange-rates', requireAnyPermission('fin.view', 'purch.view'), asyncHandler(async (req, res) => {
  res.json(await rates.listRates(authOf(req), ExchangeRateQuery.parse(req.query)));
}));
r.post('/exchange-rates', requirePermission('fin.rate.manage'), asyncHandler(async (req, res) => {
  res.json(await rates.setRate(authOf(req), SetExchangeRateRequest.parse(req.body)));
}));

// ---------------------------------------------------------------- inventory account per item category (core enhancement 1; 0074)
r.get('/inventory-accounts', requireAnyPermission('fin.view', 'fin.report.view'), asyncHandler(async (req, res) => {
  res.json(await inventoryAccounts.listInventoryAccounts(authOf(req)));
}));
r.post('/inventory-accounts/map', requirePermission('fin.inventory_account.map'), idempotent(), asyncHandler(async (req, res) => {
  res.json(await inventoryAccounts.mapInventoryAccount(authOf(req), MapInventoryAccountRequest.parse(req.body), signMeta(req)));
}));

// ---------------------------------------------------------------- cost rates per production line (M6 task 6; 0059)
// Read by Finance and Production; kept by the Finance Manager (fin.cost_rate.manage). PATCH corrects a rate not yet in force.
r.get('/cost-rates', requireAnyPermission('fin.view', 'prod.view'), asyncHandler(async (req, res) => {
  res.json(await costRates.listCostRates(authOf(req), CostRateQuery.parse(req.query)));
}));
r.post('/cost-rates', requirePermission('fin.cost_rate.manage'), asyncHandler(async (req, res) => {
  res.status(201).json(await costRates.createCostRate(authOf(req), CreateCostRateRequest.parse(req.body)));
}));
r.patch('/cost-rates/:id', requirePermission('fin.cost_rate.manage'), asyncHandler(async (req, res) => {
  res.json(await costRates.updateCostRate(authOf(req), idOf(req), UpdateCostRateRequest.parse(req.body)));
}));

// Requisition budgets (PRC-04): Finance sees them; the Finance Manager keeps them.
r.get('/budgets', requirePermission('fin.view'), asyncHandler(async (req, res) => {
  res.json(await budgets.listBudgets(authOf(req), BudgetQuery.parse(req.query)));
}));
r.post('/budgets', requirePermission('fin.budget.manage'), asyncHandler(async (req, res) => {
  res.status(201).json(await budgets.createBudget(authOf(req), CreateBudgetRequest.parse(req.body)));
}));
r.patch('/budgets/:id', requirePermission('fin.budget.manage'), asyncHandler(async (req, res) => {
  res.json(await budgets.updateBudget(authOf(req), idOf(req), UpdateBudgetRequest.parse(req.body)));
}));

// Bank reconciliation (FIN-02, 0108): Finance reads; the Accountant (fin.bank.reconcile) imports, matches and records
// statement balances; the Finance Manager (fin.bank.lock) locks a reconciled month with an e-signature.
const BANK_VIEW = requirePermission('fin.view');
const BANK_WORK = requirePermission('fin.bank.reconcile');
r.get('/bank/accounts', BANK_VIEW, asyncHandler(async (req, res) => { res.json(await bank.listBankAccounts(authOf(req))); }));
r.get('/bank/statement-lines', BANK_VIEW, asyncHandler(async (req, res) => { res.json(await bank.listStatementLines(authOf(req), BankLinesQuery.parse(req.query))); }));
r.get('/bank/book-lines', BANK_VIEW, asyncHandler(async (req, res) => { res.json(await bank.listBookLines(authOf(req), BankLinesQuery.parse(req.query))); }));
r.post('/bank/statement-lines', BANK_WORK, asyncHandler(async (req, res) => {
  res.status(201).json(await bank.addStatementLines(authOf(req), AddStatementLinesRequest.parse(req.body)));
}));
r.post('/bank/statement-lines/:id/void', BANK_WORK, asyncHandler(async (req, res) => {
  res.json(await bank.voidStatementLine(authOf(req), idOf(req), VoidStatementLineRequest.parse(req.body).reason));
}));
r.post('/bank/matches/auto', BANK_WORK, asyncHandler(async (req, res) => { res.json(await bank.autoMatch(authOf(req), AutoMatchRequest.parse(req.body).accountId)); }));
r.post('/bank/matches', BANK_WORK, asyncHandler(async (req, res) => { res.status(201).json(await bank.manualMatch(authOf(req), ManualMatchRequest.parse(req.body))); }));
r.post('/bank/matches/:id/undo', BANK_WORK, asyncHandler(async (req, res) => {
  res.json(await bank.undoMatch(authOf(req), idOf(req), UndoMatchRequest.parse(req.body).reason));
}));
r.get('/bank/reconciliations', BANK_VIEW, asyncHandler(async (req, res) => { res.json(await bank.listReconciliations(authOf(req), ReconciliationQuery.parse(req.query))); }));
r.post('/bank/reconciliations', BANK_WORK, asyncHandler(async (req, res) => {
  res.status(201).json(await bank.createReconciliation(authOf(req), CreateReconciliationRequest.parse(req.body)));
}));
r.patch('/bank/reconciliations/:id', BANK_WORK, asyncHandler(async (req, res) => {
  res.json(await bank.updateReconciliation(authOf(req), idOf(req), UpdateReconciliationRequest.parse(req.body)));
}));
r.get('/bank/reconciliations/:id/statement', BANK_VIEW, asyncHandler(async (req, res) => { res.json(await bank.reconciliationStatement(authOf(req), idOf(req))); }));

const arListQuery = z.object({ search: z.string().trim().max(80).optional(), postedOnly: z.literal('true').optional() });
const AR_VIEW = requirePermission('fin.view');
const AR_REPORT = requirePermission('fin.report.view');
const INVOICE = requirePermission(ar.INVOICE);
const RECEIPT = requirePermission(ar.RECEIPT);
const once = idempotent();
r.post('/bank/reconciliations/:id/lock', requirePermission('fin.bank.lock'), once, asyncHandler(async (req, res) => {
  res.json(await bank.lockReconciliation(authOf(req), idOf(req), LockReconciliationRequest.parse(req.body), requestMeta(req)));
}));
const customerOfQuery = (req: Request) => IdParam.parse({ id: req.query.customerId }).id;
const signMeta = (req: Request) => ({ ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null });

r.get('/invoice-sources', AR_VIEW, asyncHandler(async (req, res) => {
  res.json(await ar.invoiceSources(authOf(req), customerOfQuery(req)));
}));
r.get('/receipt-banks', AR_VIEW, asyncHandler(async (req, res) => { res.json(await ar.bankAccounts(authOf(req))); }));
r.get('/receipt-proposal', AR_VIEW, asyncHandler(async (req, res) => {
  res.json(await arReports.receiptProposal(authOf(req), customerOfQuery(req), ArReportQuery.parse(req.query).asOf));
}));
r.get('/customer-ledger', AR_REPORT, asyncHandler(async (req, res) => {
  res.json(await arReports.customerLedger(authOf(req), customerOfQuery(req), ArReportQuery.parse(req.query).asOf));
}));
r.get('/ar-ageing', AR_REPORT, asyncHandler(async (req, res) => {
  const { customerId, asOf } = ArReportQuery.parse(req.query);
  res.json(await arReports.ageing(authOf(req), customerId, asOf));
}));

for (const { resource, kinds, manage, reverse } of [
  { resource: 'sales-invoices', kinds: ar.invoiceKinds, manage: INVOICE, reverse: requirePermission('fin.invoice.reverse') },
  { resource: 'credit-notes', kinds: ['CREDIT_NOTE'] as ArKind[], manage: INVOICE, reverse: requirePermission('fin.credit_note.reverse') },
  { resource: 'customer-receipts', kinds: ['CUSTOMER_RECEIPT'] as ArKind[], manage: RECEIPT, reverse: requirePermission('fin.receipt.reverse') },
]) {
  r.get(`/${resource}`, AR_VIEW, asyncHandler(async (req, res) => { const query = arListQuery.parse(req.query); res.json(await ar.list(authOf(req), kinds, { search: query.search, postedOnly: query.postedOnly === 'true' })); }));
  r.get(`/${resource}/:id`, AR_VIEW, asyncHandler(async (req, res) => { res.json(await ar.detail(authOf(req), idOf(req), kinds)); }));
  r.post(`/${resource}/:id/cancel`, manage, asyncHandler(async (req, res) => {
    res.json(await ar.cancel(authOf(req), idOf(req), kinds, ArCancel.parse(req.body).reason));
  }));
  r.post(`/${resource}/:id/reverse`, reverse, once, asyncHandler(async (req, res) => {
    res.json(await ar.reverse(authOf(req), idOf(req), kinds, ArReverse.parse(req.body).signature, signMeta(req)));
  }));
}
r.post('/sales-invoices', INVOICE, asyncHandler(async (req, res) => {
  res.status(201).json(await ar.createInvoice(authOf(req), CreateArInvoice.parse(req.body)));
}));
r.post('/sales-invoices/:id/post', INVOICE, once, asyncHandler(async (req, res) => {
  res.json(await ar.postInvoice(authOf(req), idOf(req)));
}));
const pdfVersion = z.object({ versionId: z.string().regex(/^[1-9]\d{0,17}$/).optional() }).strict();
for (const [resource, loadPdf] of [['sales-invoices', ar.invoicePdf], ['credit-notes', ar.creditPdf]] as const) {
  r.get(`/${resource}/:id/pdf`, AR_VIEW, asyncHandler(async (req, res) => {
    const { bytes, fileName } = await loadPdf(authOf(req), idOf(req), pdfVersion.parse(req.query).versionId);
    res.attachment(fileName).type('application/pdf').send(bytes);
  }));
}
r.post('/credit-notes/:id/pdf', requireAnyPermission('fin.invoice.manage', 'fin.fbr.retry'), asyncHandler(async (req, res) => {
  const auth = authOf(req);
  const id = idOf(req);
  const credit = await ar.detail(auth, id, ['CREDIT_NOTE']);
  if (credit.status !== 'POSTED' && credit.status !== 'REVERSED') throw new AppError('INVALID_TRANSITION', 'Post the credit note to issue a PDF');
  await ensureCurrentPdf(auth.companyId, id, auth);
  res.json(await pdfManifest(auth, id));
}));
r.get('/fbr-submissions', AR_VIEW, asyncHandler(async (req, res) => {
  res.json({ ...await listFbr(authOf(req), FbrListQuery.parse(req.query)),
    mode: fbrRuntime.mode, connector: fbrRuntime.mode === 'off' ? null : fbrRuntime.client?.connector ?? null });
}));
r.post('/fbr-submissions/:id/retry', requirePermission('fin.fbr.retry'), asyncHandler(async (req, res) => {
  res.json(await retryFbr(authOf(req), idOf(req)));
}));
// Review of PR #7 (0072): resolve an outcome PRAL never confirmed (e-signed, Finance Manager).
r.post('/fbr-submissions/:id/reconcile', requirePermission('fin.fbr.retry'), idempotent(), asyncHandler(async (req, res) => {
  res.json(await reconcileFbr(authOf(req), idOf(req), ReconcileFbrRequest.parse(req.body), signMeta(req)));
}));
r.post('/credit-notes', INVOICE, asyncHandler(async (req, res) => {
  res.status(201).json(await ar.createCredit(authOf(req), CreateArCredit.parse(req.body)));
}));
r.post('/credit-notes/:id/submit', INVOICE, once, asyncHandler(async (req, res) => {
  res.json(await ar.submitCredit(authOf(req), idOf(req)));
}));
r.post('/customer-receipts', RECEIPT, asyncHandler(async (req, res) => {
  res.status(201).json(await ar.createReceipt(authOf(req), CreateArReceipt.parse(req.body)));
}));
r.post('/customer-receipts/:id/post', RECEIPT, once, asyncHandler(async (req, res) => {
  res.json(await ar.postReceipt(authOf(req), idOf(req)));
}));

// ---------------------------------------------------------------- fixed assets (owner 2026-12-04, FIN-06; 0091)
const ASSET_VIEW = requirePermission('fin.view');
const CATEGORY_MANAGE = requirePermission(assets.CATEGORY_MANAGE);
const ASSET_MANAGE = requirePermission(assets.ASSET_MANAGE);
r.get('/asset-categories', ASSET_VIEW, asyncHandler(async (req, res) => { res.json(await assets.listCategories(authOf(req))); }));
r.post('/asset-categories', CATEGORY_MANAGE, asyncHandler(async (req, res) => {
  res.status(201).json(await assets.createCategory(authOf(req), AssetCategoryRequest.parse(req.body)));
}));
r.patch('/asset-categories/:id', CATEGORY_MANAGE, asyncHandler(async (req, res) => {
  res.json(await assets.updateCategory(authOf(req), idOf(req), AssetCategoryRequest.parse(req.body)));
}));
r.post('/asset-categories/:id/activate', CATEGORY_MANAGE, asyncHandler(async (req, res) => {
  res.json(await assets.setCategoryActive(authOf(req), idOf(req), true, MasterActionRequest.parse(req.body ?? {}).reason));
}));
r.post('/asset-categories/:id/deactivate', CATEGORY_MANAGE, asyncHandler(async (req, res) => {
  res.json(await assets.setCategoryActive(authOf(req), idOf(req), false, DeactivateRequest.parse(req.body ?? {}).reason));
}));
r.get('/assets', ASSET_VIEW, asyncHandler(async (req, res) => { res.json(await assets.listAssets(authOf(req), FixedAssetListQuery.parse(req.query))); }));
r.get('/assets/:id', ASSET_VIEW, asyncHandler(async (req, res) => { res.json(await assets.getAsset(authOf(req), idOf(req))); }));
r.post('/assets', ASSET_MANAGE, asyncHandler(async (req, res) => {
  res.status(201).json(await assets.createAsset(authOf(req), FixedAssetRequest.parse(req.body)));
}));
r.patch('/assets/:id', ASSET_MANAGE, asyncHandler(async (req, res) => {
  res.json(await assets.updateAsset(authOf(req), idOf(req), FixedAssetRequest.parse(req.body)));
}));
r.post('/assets/:id/cancel', ASSET_MANAGE, asyncHandler(async (req, res) => {
  res.json(await assets.cancelAsset(authOf(req), idOf(req), DeactivateRequest.parse(req.body ?? {}).reason));
}));
r.post('/assets/:id/capitalise', ASSET_MANAGE, once, asyncHandler(async (req, res) => {
  res.json(await assets.capitaliseAsset(authOf(req), idOf(req), CapitaliseAssetRequest.parse(req.body)));
}));
r.post('/assets/:id/dispose', requirePermission(assets.ASSET_DISPOSE), once, asyncHandler(async (req, res) => {
  res.json(await assets.disposeAsset(authOf(req), idOf(req), DisposeAssetRequest.parse(req.body), requestMeta(req)));
}));
r.get('/depreciation-runs', ASSET_VIEW, asyncHandler(async (req, res) => {
  res.json(await assets.listRuns(authOf(req), DepreciationRunListQuery.parse(req.query)));
}));
r.get('/depreciation-runs/:id', ASSET_VIEW, asyncHandler(async (req, res) => { res.json(await assets.getRun(authOf(req), idOf(req))); }));
// Idempotent per month: a second run of a month returns the first (200 instead of 201).
r.post('/depreciation-runs', ASSET_MANAGE, once, asyncHandler(async (req, res) => {
  const { run, created } = await assets.runDepreciation(authOf(req), DepreciationRunRequest.parse(req.body).periodId);
  res.status(created ? 201 : 200).json(run);
}));
r.post('/depreciation-runs/:id/reverse', requirePermission(assets.ASSET_REVERSE), once, asyncHandler(async (req, res) => {
  res.json(await assets.reverseRun(authOf(req), idOf(req), ReverseDepreciationRunRequest.parse(req.body), requestMeta(req)));
}));
