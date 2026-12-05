// Sidebar entries and the permissions that show them (architecture §8: "the menu shows only what the
// user's permissions allow"). Pure data + one function, so it can be tested without a browser.
import { importPermissions, settingPermissions, type PermissionKey } from '@albert/shared';

export interface MenuEntry {
  key: string;
  label: string;
  path: string;
  group?: 'Sales' | 'Procurement' | 'Warehouse' | 'Production' | 'Quality' | 'Quality control' | 'Quality assurance' | 'Masters' | 'Finance' | 'Compliance' | 'Administration';
  /** Visible when the user holds ANY of these; omitted = everyone signed in. */
  anyOf?: PermissionKey[];
}

export const MENU: MenuEntry[] = [
  { key: 'home', label: 'Home', path: '/' },
  { key: 'inbox', label: 'My approvals', path: '/approvals', anyOf: ['core.approval.inbox'] },
  { key: 'customers', label: 'Customers', path: '/master/customers', group: 'Sales', anyOf: ['master.view'] },
  { key: 'price-lists', label: 'Price lists', path: '/master/price-lists', group: 'Sales', anyOf: ['master.view'] },
  { key: 'price-lookup', label: 'Price lookup', path: '/sales/price-lookup', group: 'Sales', anyOf: ['master.view', 'sales.view'] },
  { key: 'quotations', label: 'Quotations', path: '/sales/quotations', group: 'Sales', anyOf: ['sales.view'] },
  { key: 'enquiries', label: 'Customer enquiries', path: '/sales/enquiries', group: 'Sales', anyOf: ['sales.view'] },
  { key: 'sales-orders', label: 'Sales orders', path: '/sales/orders', group: 'Sales', anyOf: ['sales.view'] },
  { key: 'sales-department-reports', label: 'Sales reports', path: '/reports/department?report=order-book', group: 'Sales', anyOf: ['sales.view'] },
  { key: 'sales-tracking', label: 'Document tracking', path: '/reports/document-tracking?view=sales', group: 'Sales', anyOf: ['fg.view'] },
  { key: 'delivery-orders', label: 'Delivery orders', path: '/sales/delivery-orders', group: 'Sales', anyOf: ['fg.view'] },
  { key: 'customer-returns', label: 'Customer returns', path: '/sales/customer-returns', group: 'Sales', anyOf: ['fg.view'] },
  { key: 'credit-hold', label: 'Credit hold', path: '/sales/credit-hold', group: 'Sales', anyOf: ['sales.order.credit_override'] },
  { key: 'requisitions', label: 'Requisitions', path: '/purch/requisitions', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'rfqs', label: 'Requests for quotation', path: '/purch/rfqs', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'purchase-orders', label: 'Purchase orders', path: '/purch/orders', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'grns', label: 'Goods received (GRN)', path: '/purch/grns', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'igps', label: 'Inward gate passes', path: '/purch/igps', group: 'Procurement', anyOf: ['purch.view','purch.igp.create'] },
  { key: 'imports', label: 'Import records', path: '/purch/imports', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'procurement-tracking', label: 'Document tracking', path: '/reports/document-tracking?view=procurement', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'procurement-department-reports', label: 'Procurement reports', path: '/reports/department?report=requisition-lead-time', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'landed-costs', label: 'Landed costs', path: '/purch/landed-costs', group: 'Procurement', anyOf: ['purch.view'] },
  { key: 'vendor-invoices', label: 'Vendor invoices', path: '/purch/vendor-invoices', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'vendor-payments', label: 'Vendor payments', path: '/purch/vendor-payments', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'letters-of-credit', label: 'Letters of credit', path: '/purch/lcs', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'debit-notes', label: 'Debit notes', path: '/purch/debit-notes', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'vendor-ledger', label: 'Vendor ledger', path: '/purch/vendor-ledger', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'ap-ageing', label: 'AP ageing', path: '/purch/ap-ageing', group: 'Procurement', anyOf: ['purch.view', 'fin.view'] },
  { key: 'stock-adjustments', label: 'Stock adjustments', path: '/inv/adjustments', group: 'Warehouse', anyOf: ['inv.stock.view'] },
  { key: 'cycle-counts', label: 'Cycle counts', path: '/inv/cycle-counts', group: 'Warehouse', anyOf: ['inv.stock.view'] },
  { key: 'prod-planning', label: 'Planning (MRP)', path: '/prod/planning', group: 'Production', anyOf: ['prod.view'] },
  { key: 'prod-orders', label: 'Production orders', path: '/prod/orders', group: 'Production', anyOf: ['prod.view'] },
  { key: 'production-department-reports', label: 'Plan vs actual batches', path: '/reports/department?report=production-plan-actual', group: 'Production', anyOf: ['prod.view'] },
  { key: 'prod-extra-issues', label: 'Extra issuances', path: '/prod/extra-issues', group: 'Production', anyOf: ['prod.view', 'fin.costing.view'] },
  { key: 'qc-specs', label: 'Specifications', path: '/qc/specs', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'qc-samples', label: 'Sample queue', path: '/qc/samples', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'qc-review', label: 'Results review', path: '/qc/review', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'qc-lots', label: 'Lot disposition', path: '/qc/lots', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'qc-oos', label: 'OOS investigations', path: '/qc/oos', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'qc-coas', label: 'Certificates of analysis', path: '/qc/coas', group: 'Quality control', anyOf: ['qc.view'] },
  { key: 'traceability', label: 'Traceability', path: '/quality/traceability', group: 'Quality', anyOf: ['qa.trace.view'] },
  { key: 'qa-expired', label: 'Expired lots', path: '/qa/expired-lots', group: 'Quality assurance', anyOf: ['qa.view'] },
  { key: 'qa-deviations', label: 'Deviations', path: '/qa/deviations', group: 'Quality assurance', anyOf: ['qa.view'] },
  { key: 'qa-batch-release', label: 'Batch release queue', path: '/qa/batches', group: 'Quality assurance', anyOf: ['qa.view'] },
  { key: 'qa-controlled', label: 'Controlled substances', path: '/qa/controlled', group: 'Quality assurance', anyOf: ['qa.view', 'inv.stock.view', 'purch.view'] },
  { key: 'items', label: 'Items', path: '/master/items', group: 'Masters', anyOf: ['master.view'] },
  { key: 'formulas', label: 'Master formulas', path: '/master/formulas', group: 'Masters', anyOf: ['master.view'] },
  { key: 'products', label: 'Products', path: '/master/products', group: 'Masters', anyOf: ['master.view'] },
  { key: 'vendors', label: 'Vendors', path: '/master/vendors', group: 'Masters', anyOf: ['master.view'] },
  { key: 'avl', label: 'Approved sources (AVL)', path: '/master/approved-sources', group: 'Masters', anyOf: ['master.view'] },
  { key: 'categories', label: 'Item categories', path: '/master/item-categories', group: 'Masters', anyOf: ['master.view'] },
  { key: 'uoms', label: 'Units of measure', path: '/master/uoms', group: 'Masters', anyOf: ['master.view'] },
  { key: 'conversions', label: 'UoM conversions', path: '/master/uom-conversions', group: 'Masters', anyOf: ['master.view'] },
  { key: 'warehouses', label: 'Warehouses', path: '/master/warehouses', group: 'Masters', anyOf: ['master.view'] },
  { key: 'production-lines', label: 'Production lines', path: '/master/production-lines', group: 'Masters', anyOf: ['master.view'] },
  { key: 'locations', label: 'Locations', path: '/master/locations', group: 'Masters', anyOf: ['master.view'] },
  { key: 'tax-codes', label: 'Tax codes', path: '/master/tax-codes', group: 'Masters', anyOf: ['master.view'] },
  { key: 'sales-invoices', label: 'Sales invoices', path: '/fin/sales-invoices', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'credit-notes', label: 'Credit notes', path: '/fin/credit-notes', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'customer-receipts', label: 'Customer receipts', path: '/fin/customer-receipts', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'fbr-submissions', label: 'FBR submissions', path: '/fin/fbr-submissions', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'customer-ledger', label: 'Customer ledger', path: '/fin/customer-ledger', group: 'Finance', anyOf: ['fin.report.view'] },
  { key: 'ar-ageing', label: 'AR ageing', path: '/fin/ar-ageing', group: 'Finance', anyOf: ['fin.report.view'] },
  { key: 'fin-reports', label: 'Reports', path: '/fin/reports', group: 'Finance', anyOf: ['fin.report.view'] },
  { key: 'finance-department-reports', label: 'Profitability and tax reports', path: '/reports/department?report=sales-tax', group: 'Finance', anyOf: ['fin.report.view', 'fin.costing.view'] },
  { key: 'journals', label: 'Journals', path: '/fin/journals', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'accounts', label: 'Chart of accounts', path: '/fin/accounts', group: 'Finance', anyOf: ['fin.view', 'master.view'] },
  { key: 'inventory-accounts', label: 'Inventory accounts', path: '/fin/inventory-accounts', group: 'Finance', anyOf: ['fin.view', 'fin.report.view'] },
  { key: 'fixed-assets', label: 'Fixed assets', path: '/fin/assets', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'posting-rules', label: 'Posting rules', path: '/fin/posting-rules', group: 'Finance', anyOf: ['fin.view', 'master.view'] },
  { key: 'cost-centers', label: 'Cost centres', path: '/fin/cost-centers', group: 'Finance', anyOf: ['fin.view', 'master.view'] },
  { key: 'exchange-rates', label: 'Exchange rates', path: '/fin/exchange-rates', group: 'Finance', anyOf: ['fin.view', 'purch.view'] },
  { key: 'cost-rates', label: 'Cost rates', path: '/fin/cost-rates', group: 'Finance', anyOf: ['fin.view', 'prod.view'] },
  { key: 'bank-reconciliation', label: 'Bank reconciliation', path: '/fin/bank', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'budgets', label: 'Requisition budgets', path: '/fin/budgets', group: 'Finance', anyOf: ['fin.view'] },
  { key: 'periods', label: 'Fiscal periods', path: '/fiscal-periods', group: 'Finance', anyOf: ['core.period.manage', 'core.period.close', 'fin.view'] },
  { key: 'audit', label: 'Audit trail', path: '/audit', group: 'Compliance', anyOf: ['core.audit.view'] },
  { key: 'users', label: 'Users', path: '/admin/users', group: 'Administration', anyOf: ['core.user.manage'] },
  { key: 'roles', label: 'Roles', path: '/admin/roles', group: 'Administration', anyOf: ['core.role.manage', 'core.user.manage'] },
  { key: 'approval-rules', label: 'Approval rules', path: '/admin/approval-rules', group: 'Administration', anyOf: ['core.settings.manage'] },
  { key: 'number-series', label: 'Number series', path: '/admin/number-series', group: 'Administration', anyOf: ['core.settings.manage'] },
  { key: 'settings', label: 'Settings', path: '/admin/settings', group: 'Administration', anyOf: settingPermissions },
  { key: 'data-import', label: 'Data import', path: '/admin/data-import', group: 'Administration', anyOf: importPermissions },
];

/** The menu entry a location belongs to: the longest entry path that prefixes it (for highlighting). */
export function selectedMenuPath(pathname: string): string {
  const hits = MENU.filter((m) => (m.path === '/' ? pathname === '/' : pathname === m.path || pathname.startsWith(`${m.path}/`)));
  return hits.sort((a, b) => b.path.length - a.path.length)[0]?.path ?? pathname;
}

export function visibleMenu(permissions: readonly PermissionKey[]): MenuEntry[] {
  const held = new Set(permissions);
  return MENU.filter((m) => !m.anyOf || m.anyOf.some((k) => held.has(k)));
}
