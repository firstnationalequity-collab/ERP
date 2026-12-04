import type { DepartmentReport, DepartmentReportQuery, FinanceReportResult, ReportColumn } from '@albert/shared';
import type { SQL } from 'drizzle-orm';
import type { AuthContext } from '../../core/auth/auth.service';
import { amount, col, detail, limitRows, reportDates, ReportDecimal, subtotal } from '../finance/reports.service';
import { profitability, salesTax, withholding } from './department-finance.repo';
import { batchPlanActual, orderBook, otif, requisitionLeadTime, selectReport, vendorPerformance, type Scope } from './department-reports.repo';

type Column = [string, string, ReportColumn['format']?];
const margin: Column[] = [
  ['code', 'Code'], ['name', 'Name'], ['revenue', 'Net revenue (PKR)', 'money'],
  ['cogs', 'COGS (PKR)', 'money'], ['margin', 'Gross margin (PKR)', 'money'],
];
const statementHead: Column[] = [
  ['date', 'Posting date', 'date'], ['source', 'Document'], ['journal', 'Journal no.'], ['direction', 'Direction'], ['party', 'Counterparty code'],
];
const statementRate: Column[] = [['tax_code', 'Tax code'], ['tax_rate', 'Rate (%)']];
const reports: Record<DepartmentReport, { columns: Column[]; query(scope: Scope): SQL; source?: string }> = {
  'requisition-lead-time': { query: requisitionLeadTime, source: 'PO', columns: [
    ['requisition', 'Requisition'], ['department', 'Department'], ['requested', 'PR date', 'date'], ['source', 'PO'],
    ['issued', 'PO date', 'date'], ['days', 'Calendar days'], ['vendor', 'Vendor'], ['item', 'Item'], ['quantity', 'Ordered qty', 'quantity'],
  ] },
  'vendor-performance': { query: vendorPerformance, columns: [
    ['vendor', 'Vendor code'], ['name', 'Vendor'], ['orders', 'POs due'], ['due_lines', 'PO lines due'], ['on_time', 'Lines received in full by due date'],
    ['on_time_pct', 'On time (%)'], ['received_lots', 'Received lots'], ['rejected_lots', 'Rejected lots'], ['rejected_pct', 'Rejected (%)'],
  ] },
  'order-book': { query: orderBook, source: 'SO', columns: [
    ['source', 'Order'], ['date', 'Order date', 'date'], ['customer', 'Customer'], ['item', 'Item'], ['unit', 'Unit'], ['status', 'Status'],
    ['quantity', 'Ordered qty', 'quantity'], ['delivered', 'Delivered qty', 'quantity'], ['outstanding', 'Open qty', 'quantity'],
    ['currency', 'Currency'], ['open_value', 'Open value', 'money'],
  ] },
  otif: { query: otif, source: 'SO', columns: [
    ['source', 'Order'], ['due', 'Requested date', 'date'], ['customer', 'Customer'], ['lines', 'Order lines'],
    ['complete_on_time', 'Lines complete on time'], ['result', 'Delivery result'],
  ] },
  'production-plan-actual': { query: batchPlanActual, source: 'PROD_ORDER', columns: [
    ['source', 'Batch'], ['planned', 'Planned date', 'date'], ['manufactured', 'Manufacturing date', 'date'],
    ['product', 'Product'], ['status', 'Status'], ['unit', 'Batch unit'], ['plan_qty', 'Planned batch size', 'quantity'],
    ['expected_output', 'Expected output (base unit)', 'quantity'], ['actual_qty', 'Verified output (base unit)', 'quantity'],
    ['variance_qty', 'Output variance (base unit)', 'quantity'], ['yield_pct', 'Yield (%)'],
  ] },
  'profit-by-product': { query: (scope) => profitability(scope, 'product'), columns: margin },
  'profit-by-customer': { query: (scope) => profitability(scope, 'customer'), columns: margin },
  'sales-tax': { query: salesTax, columns: [
    ...statementHead, ['registration', 'STRN / NTN'], ...statementRate, ['net', 'Taxable value (PKR)', 'money'], ['tax', 'Tax (PKR)', 'money'],
  ] },
  wht: { query: withholding, columns: [
    ...statementHead, ['ntn', 'NTN'], ...statementRate, ['base', 'WHT base (PKR)', 'money'], ['tax', 'WHT (PKR)', 'money'],
  ] },
};

export async function departmentReport(auth: AuthContext, report: DepartmentReport, filters: DepartmentReportQuery): Promise<FinanceReportResult> {
  const { from, to } = reportDates(filters);
  const definition = reports[report];
  const data = limitRows(await selectReport(definition.query({ companyId: auth.companyId, from, to })));
  const rows = data.map(({ key, source_id, source_type, journal_id, ...record }) => {
    const cells = Object.fromEntries(Object.entries(record).map(([key, value]) => [key, value ?? '']));
    const type = source_type ?? definition.source;
    return { ...detail(key, cells), ...(type && { source: { type, id: source_id ?? null, journalId: journal_id ?? undefined } }) };
  });
  if (report === 'otif' && data.length) {
    const met = data.filter((row) => row.result === 'On time in full').length;
    const percentage = new ReportDecimal(met).times(100).div(data.length).toFixed(2);
    rows.push(subtotal('summary', { source: 'Orders meeting OTIF', result: `${met} / ${data.length} (${percentage}%)` }));
  }
  if (report === 'profit-by-customer' || report === 'profit-by-product') {
    const totals = Object.fromEntries(['revenue', 'cogs', 'margin'].map((key) =>
      [key, amount(data.reduce((sum, row) => sum.plus(row[key] ?? '0'), new ReportDecimal(0)))]));
    rows.push(subtotal('summary', { code: 'Total', ...totals }));
  }
  return { columns: definition.columns.map(([key, title, format]) => col(key, title, format)), rows };
}
