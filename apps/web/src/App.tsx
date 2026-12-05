import { lazy, Suspense, type ComponentType } from 'react';
import { Spin } from 'antd';
import { Navigate, Route, Routes } from 'react-router-dom';
import { importPermissions, settingPermissions } from '@albert/shared';
import { departmentReports } from '@albert/shared';
import { useAuth } from './auth/AuthContext';
import { LoginPage } from './auth/LoginPage';
import { ChangePasswordPage } from './auth/ChangePasswordPage';
import { AppLayout } from './layouts/AppLayout';
import { RequirePermission } from './components/RequirePermission';
import { HomePage } from './pages/HomePage';

// Code split by module (M10 item 7): each module's screens are one chunk, loaded the first time one of its
// pages opens. Login, layout and the home dashboard stay in the main bundle.
const core = () => import('./pages/core');
const master = () => import('./pages/master');
const sales = () => import('./pages/sales');
const fin = () => import('./pages/fin');
const purch = () => import('./pages/purch');
const prod = () => import('./pages/prod');
const qc = () => import('./pages/qc');
const qa = () => import('./pages/qa');
const inv = () => import('./pages/inv');

type PropsOf<C> = C extends ComponentType<infer P> ? P : never;

/** A named export of a lazily loaded module chunk, as a component. */
function page<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(async () => ({ default: (await load())[name] as M[K] & ComponentType<PropsOf<M[K]>> }));
}

const InboxPage = page(core, 'InboxPage');
const UsersPage = page(core, 'UsersPage');
const RolesPage = page(core, 'RolesPage');
const ApprovalRulesPage = page(core, 'ApprovalRulesPage');
const AppSettingsPage = page(core, 'AppSettingsPage');
const DataImportPage = page(core, 'DataImportPage');
const NumberSeriesPage = page(core, 'NumberSeriesPage');
const FiscalPeriodsPage = page(core, 'FiscalPeriodsPage');
const AuditPage = page(core, 'AuditPage');
const CategoriesPage = page(master, 'CategoriesPage');
const ConversionsPage = page(master, 'ConversionsPage');
const LocationsPage = page(master, 'LocationsPage');
const ProductionLinesPage = page(master, 'ProductionLinesPage');
const TaxCodesPage = page(master, 'TaxCodesPage');
const UomsPage = page(master, 'UomsPage');
const WarehousesPage = page(master, 'WarehousesPage');
const ItemsPage = page(master, 'ItemsPage');
const CustomersPage = page(master, 'CustomersPage');
const VendorsPage = page(master, 'VendorsPage');
const ApprovedSourcesPage = page(master, 'ApprovedSourcesPage');
const ProductsPage = page(master, 'ProductsPage');
const FormulasPage = page(master, 'FormulasPage');
const PriceListsPage = page(master, 'PriceListsPage');
const PriceLookupPage = page(sales, 'PriceLookupPage');
const QuotationsPage = page(sales, 'QuotationsPage');
const EnquiriesPage = page(sales, 'EnquiriesPage');
const CustomerReturnsPage = page(sales, 'CustomerReturnsPage');
const DeliveriesPage = page(sales, 'DeliveriesPage');
const SalesOrdersPage = page(sales, 'SalesOrdersPage');
const AccountsPage = page(fin, 'AccountsPage');
const CostCentersPage = page(fin, 'CostCentersPage');
const JournalsPage = page(fin, 'JournalsPage');
const PostingRulesPage = page(fin, 'PostingRulesPage');
const ExchangeRatesPage = page(fin, 'ExchangeRatesPage');
const CostRatesPage = page(fin, 'CostRatesPage');
const BudgetsPage = page(fin, 'BudgetsPage');
const BankReconciliationPage = page(fin, 'BankReconciliationPage');
const InventoryAccountsPage = page(fin, 'InventoryAccountsPage');
const FixedAssetsPage = page(fin, 'FixedAssetsPage');
const ArDocumentsPage = page(fin, 'ArDocumentsPage');
const ArReportsPage = page(fin, 'ArReportsPage');
const FbrSubmissionsPage = page(fin, 'FbrSubmissionsPage');
const FinanceReportsPage = page(fin, 'FinanceReportsPage');
const PurchaseOrdersPage = page(purch, 'PurchaseOrdersPage');
const RequisitionsPage = page(purch, 'RequisitionsPage');
const GrnPage = page(purch, 'GrnPage');
const GatePassesPage = page(purch, 'GatePassesPage');
const ImportRecordsPage = page(purch, 'ImportRecordsPage');
const RfqsPage = page(purch, 'RfqsPage');
const LandedCostPage = page(purch, 'LandedCostPage');
const VendorInvoicesPage = page(purch, 'VendorInvoicesPage');
const VendorPaymentsPage = page(purch, 'VendorPaymentsPage');
const LettersOfCreditPage = page(purch, 'LettersOfCreditPage');
const DebitNotesPage = page(purch, 'DebitNotesPage');
const ApAgeingPage = page(purch, 'ApAgeingPage');
const VendorLedgerPage = page(purch, 'VendorLedgerPage');
const ProductionOrdersPage = page(prod, 'ProductionOrdersPage');
const ExtraIssuesPage = page(prod, 'ExtraIssuesPage');
const PlanningPage = page(prod, 'PlanningPage');
const StockAdjustmentsPage = page(inv, 'StockAdjustmentsPage');
const CycleCountsPage = page(inv, 'CycleCountsPage');
const SpecsPage = page(qc, 'SpecsPage');
const SamplesPage = page(qc, 'SamplesPage');
const DispositionPage = page(qc, 'DispositionPage');
const CoaPage = page(qc, 'CoaPage');
const OosPage = page(qc, 'OosPage');
const ExpiredLotsPage = page(qa, 'ExpiredLotsPage');
const DeviationsPage = page(qa, 'DeviationsPage');
const BatchReleasePage = page(qa, 'BatchReleasePage');
const ControlledSubstancesPage = page(qa, 'ControlledSubstancesPage');
const TraceabilityPage = page(qa, 'TraceabilityPage');
const DocumentTrackingPage = page(() => import('./pages/DocumentTrackingPage'), 'DocumentTrackingPage');
const DepartmentReportsPage = page(() => import('./pages/DepartmentReportsPage'), 'DepartmentReportsPage');
const LotSummaryPage = page(qa, 'LotSummaryPage');

const pageLoading = (
  <div style={{ padding: 48, display: 'grid', placeItems: 'center' }}>
    <Spin />
  </div>
);

export function App() {
  const { user, restoring } = useAuth();

  if (restoring) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
        <Spin size="large" />
      </div>
    );
  }
  if (!user) return <LoginPage />;
  // First login, admin reset or 90-day expiry: nothing else until the password is changed (the API enforces it too).
  if (user.mustChangePassword || user.passwordExpired) return <ChangePasswordPage forced />;

  return (
    <AppLayout>
      <Suspense fallback={pageLoading}>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/change-password" element={<ChangePasswordPage forced={false} />} />
        <Route path="/approvals" element={<RequirePermission anyOf={['core.approval.inbox']}><InboxPage /></RequirePermission>} />
        <Route path="/master/items" element={<RequirePermission anyOf={['master.view']}><ItemsPage /></RequirePermission>} />
        <Route path="/master/formulas" element={<RequirePermission anyOf={['master.view']}><FormulasPage /></RequirePermission>} />
        <Route path="/master/products" element={<RequirePermission anyOf={['master.view']}><ProductsPage /></RequirePermission>} />
        <Route path="/master/customers" element={<RequirePermission anyOf={['master.view']}><CustomersPage /></RequirePermission>} />
        <Route path="/master/price-lists" element={<RequirePermission anyOf={['master.view']}><PriceListsPage /></RequirePermission>} />
        <Route path="/sales/quotations" element={<RequirePermission anyOf={['sales.view']}><QuotationsPage /></RequirePermission>} />
        <Route path="/sales/enquiries" element={<RequirePermission anyOf={['sales.view']}><EnquiriesPage /></RequirePermission>} />
        <Route path="/sales/delivery-orders" element={<RequirePermission anyOf={['fg.view']}><DeliveriesPage /></RequirePermission>} />
        <Route path="/sales/customer-returns" element={<RequirePermission anyOf={['fg.view']}><CustomerReturnsPage /></RequirePermission>} />
        <Route path="/sales/orders" element={<RequirePermission anyOf={['sales.view']}><SalesOrdersPage /></RequirePermission>} />
        <Route path="/sales/credit-hold" element={<RequirePermission anyOf={['sales.view']}><SalesOrdersPage key="hold" creditHold /></RequirePermission>} />
        <Route path="/prod/orders" element={<RequirePermission anyOf={['prod.view']}><ProductionOrdersPage /></RequirePermission>} />
        <Route path="/prod/extra-issues" element={<RequirePermission anyOf={['prod.view', 'fin.costing.view']}><ExtraIssuesPage /></RequirePermission>} />
        <Route path="/prod/planning" element={<RequirePermission anyOf={['prod.view']}><PlanningPage /></RequirePermission>} />
        <Route path="/inv/adjustments" element={<RequirePermission anyOf={['inv.stock.view']}><StockAdjustmentsPage /></RequirePermission>} />
        <Route path="/inv/cycle-counts" element={<RequirePermission anyOf={['inv.stock.view']}><CycleCountsPage /></RequirePermission>} />
        <Route path="/sales/price-lookup" element={<RequirePermission anyOf={['master.view', 'sales.view']}><PriceLookupPage /></RequirePermission>} />
        <Route path="/master/vendors" element={<RequirePermission anyOf={['master.view']}><VendorsPage /></RequirePermission>} />
        <Route path="/master/approved-sources" element={<RequirePermission anyOf={['master.view']}><ApprovedSourcesPage /></RequirePermission>} />
        <Route path="/master/item-categories" element={<RequirePermission anyOf={['master.view']}><CategoriesPage /></RequirePermission>} />
        <Route path="/master/uoms" element={<RequirePermission anyOf={['master.view']}><UomsPage /></RequirePermission>} />
        <Route path="/master/uom-conversions" element={<RequirePermission anyOf={['master.view']}><ConversionsPage /></RequirePermission>} />
        <Route path="/master/warehouses" element={<RequirePermission anyOf={['master.view']}><WarehousesPage /></RequirePermission>} />
        <Route path="/master/production-lines" element={<RequirePermission anyOf={['master.view']}><ProductionLinesPage /></RequirePermission>} />
        <Route path="/master/locations" element={<RequirePermission anyOf={['master.view']}><LocationsPage /></RequirePermission>} />
        <Route path="/master/tax-codes" element={<RequirePermission anyOf={['master.view']}><TaxCodesPage /></RequirePermission>} />
        <Route path="/purch/requisitions" element={<RequirePermission anyOf={['purch.view']}><RequisitionsPage /></RequirePermission>} />
        <Route path="/purch/orders" element={<RequirePermission anyOf={['purch.view']}><PurchaseOrdersPage /></RequirePermission>} />
        <Route path="/purch/grns" element={<RequirePermission anyOf={['purch.view']}><GrnPage /></RequirePermission>} />
        <Route path="/purch/igps" element={<RequirePermission anyOf={['purch.view','purch.igp.create']}><GatePassesPage /></RequirePermission>} />
        <Route path="/purch/imports" element={<RequirePermission anyOf={['purch.view']}><ImportRecordsPage /></RequirePermission>} />
        <Route path="/purch/rfqs" element={<RequirePermission anyOf={['purch.view']}><RfqsPage /></RequirePermission>} />
        <Route path="/purch/landed-costs" element={<RequirePermission anyOf={['purch.view']}><LandedCostPage /></RequirePermission>} />
        <Route path="/purch/vendor-invoices" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><VendorInvoicesPage /></RequirePermission>} />
        <Route path="/purch/vendor-payments" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><VendorPaymentsPage /></RequirePermission>} />
        <Route path="/purch/lcs" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><LettersOfCreditPage /></RequirePermission>} />
        <Route path="/purch/debit-notes" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><DebitNotesPage /></RequirePermission>} />
        <Route path="/purch/vendor-ledger" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><VendorLedgerPage /></RequirePermission>} />
        <Route path="/purch/ap-ageing" element={<RequirePermission anyOf={['purch.view', 'fin.view']}><ApAgeingPage /></RequirePermission>} />
        <Route path="/quality/traceability" element={<RequirePermission anyOf={['qa.trace.view']}><TraceabilityPage /></RequirePermission>} />
        <Route path="/reports/document-tracking" element={<RequirePermission anyOf={['purch.view','fg.view']}><DocumentTrackingPage /></RequirePermission>} />
        <Route path="/reports/department" element={<RequirePermission anyOf={departmentReports.map((report) => report.permission)}><DepartmentReportsPage /></RequirePermission>} />
        <Route path="/quality/lots" element={<RequirePermission anyOf={['inv.stock.view','qa.trace.view']}><LotSummaryPage /></RequirePermission>} />
        <Route path="/qc/specs" element={<RequirePermission anyOf={['qc.view']}><SpecsPage /></RequirePermission>} />
        <Route path="/qc/samples" element={<RequirePermission anyOf={['qc.view']}><SamplesPage /></RequirePermission>} />
        <Route path="/qc/review" element={<RequirePermission anyOf={['qc.view']}><SamplesPage reviewQueue /></RequirePermission>} />
        <Route path="/qc/lots" element={<RequirePermission anyOf={['qc.view']}><DispositionPage /></RequirePermission>} />
        <Route path="/qc/coas" element={<RequirePermission anyOf={['qc.view']}><CoaPage /></RequirePermission>} />
        <Route path="/qc/oos" element={<RequirePermission anyOf={['qc.view']}><OosPage /></RequirePermission>} />
        <Route path="/qa/expired-lots" element={<RequirePermission anyOf={['qa.view']}><ExpiredLotsPage /></RequirePermission>} />
        <Route path="/qa/deviations" element={<RequirePermission anyOf={['qa.view']}><DeviationsPage /></RequirePermission>} />
        <Route path="/qa/batches" element={<RequirePermission anyOf={['qa.view']}><BatchReleasePage /></RequirePermission>} />
        <Route path="/qa/controlled" element={<RequirePermission anyOf={['qa.view', 'inv.stock.view', 'purch.view']}><ControlledSubstancesPage /></RequirePermission>} />
        <Route path="/fin/exchange-rates" element={<RequirePermission anyOf={['fin.view', 'purch.view']}><ExchangeRatesPage /></RequirePermission>} />
        <Route path="/fin/fbr-submissions" element={<RequirePermission anyOf={['fin.view']}><FbrSubmissionsPage /></RequirePermission>} />
        <Route path="/fin/sales-invoices" element={<RequirePermission anyOf={['fin.view']}><ArDocumentsPage key="sales-invoices" resource="sales-invoices" /></RequirePermission>} />
        <Route path="/fin/credit-notes" element={<RequirePermission anyOf={['fin.view']}><ArDocumentsPage key="credit-notes" resource="credit-notes" /></RequirePermission>} />
        <Route path="/fin/customer-receipts" element={<RequirePermission anyOf={['fin.view']}><ArDocumentsPage key="customer-receipts" resource="customer-receipts" /></RequirePermission>} />
        <Route path="/fin/customer-ledger" element={<RequirePermission anyOf={['fin.report.view']}><ArReportsPage key="customer-ledger" report="customer-ledger" /></RequirePermission>} />
        <Route path="/fin/ar-ageing" element={<RequirePermission anyOf={['fin.report.view']}><ArReportsPage key="ar-ageing" report="ar-ageing" /></RequirePermission>} />
        <Route path="/fin/reports" element={<RequirePermission anyOf={['fin.report.view']}><FinanceReportsPage /></RequirePermission>} />
        <Route path="/fin/inventory-accounts" element={<RequirePermission anyOf={['fin.view', 'fin.report.view']}><InventoryAccountsPage /></RequirePermission>} />
        <Route path="/fin/assets" element={<RequirePermission anyOf={['fin.view']}><FixedAssetsPage /></RequirePermission>} />
        <Route path="/fin/cost-rates" element={<RequirePermission anyOf={['fin.view', 'prod.view']}><CostRatesPage /></RequirePermission>} />
        <Route path="/fin/budgets" element={<RequirePermission anyOf={['fin.view']}><BudgetsPage /></RequirePermission>} />
        <Route path="/fin/bank" element={<RequirePermission anyOf={['fin.view']}><BankReconciliationPage /></RequirePermission>} />
        <Route path="/fin/journals" element={<RequirePermission anyOf={['fin.view']}><JournalsPage /></RequirePermission>} />
        <Route path="/fin/accounts" element={<RequirePermission anyOf={['fin.view', 'master.view']}><AccountsPage /></RequirePermission>} />
        <Route path="/fin/posting-rules" element={<RequirePermission anyOf={['fin.view', 'master.view']}><PostingRulesPage /></RequirePermission>} />
        <Route path="/fin/cost-centers" element={<RequirePermission anyOf={['fin.view', 'master.view']}><CostCentersPage /></RequirePermission>} />
        <Route path="/fiscal-periods" element={<RequirePermission anyOf={['core.period.manage', 'core.period.close', 'fin.view']}><FiscalPeriodsPage /></RequirePermission>} />
        <Route path="/audit" element={<RequirePermission anyOf={['core.audit.view']}><AuditPage /></RequirePermission>} />
        <Route path="/admin/users" element={<RequirePermission anyOf={['core.user.manage']}><UsersPage /></RequirePermission>} />
        <Route path="/admin/roles" element={<RequirePermission anyOf={['core.role.manage', 'core.user.manage']}><RolesPage /></RequirePermission>} />
        <Route path="/admin/approval-rules" element={<RequirePermission anyOf={['core.settings.manage']}><ApprovalRulesPage /></RequirePermission>} />
        <Route path="/admin/settings" element={<RequirePermission anyOf={settingPermissions}><AppSettingsPage /></RequirePermission>} />
        <Route path="/admin/data-import" element={<RequirePermission anyOf={importPermissions}><DataImportPage /></RequirePermission>} />
        <Route path="/admin/number-series" element={<RequirePermission anyOf={['core.settings.manage']}><NumberSeriesPage /></RequirePermission>} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
    </AppLayout>
  );
}
