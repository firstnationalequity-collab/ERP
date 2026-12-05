import { useState } from 'react';
import { Alert, App, Button, Card, DatePicker, Select, Space, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { Link, useSearchParams } from 'react-router-dom';
import { type FinanceReport, type FinanceReportQuery, type FinanceReportResult, type FiscalPeriodDto,
  type PermissionKey, type ReportColumn, type ReportRow } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { downloadExcel, exportFileName } from '../../lib/excel';
import { companyToday, formatDate, formatDecimal } from '../../lib/format';
import { buildQuery } from '../../lib/query';

const reports: { value: FinanceReport; label: string }[] = [
  { value: 'trial-balance', label: 'Trial balance' },
  { value: 'profit-loss', label: 'Profit & loss' },
  { value: 'balance-sheet', label: 'Balance sheet' },
  { value: 'general-ledger', label: 'General ledger' },
  { value: 'inventory-valuation', label: 'Inventory valuation' },
  { value: 'stock-ledger', label: 'Stock ledger' },
  { value: 'batch-cost', label: 'Batch costs' },
  { value: 'fixed-asset-register', label: 'Fixed asset register' },
  { value: 'depreciation-schedule', label: 'Depreciation schedule' },
];

const sourcePages: Record<string, { path: string; keys: PermissionKey[] }> = {
  GRN: { path: '/purch/grns', keys: ['purch.view'] },
  LANDED_COST: { path: '/purch/landed-costs', keys: ['purch.view'] },
  VENDOR_INVOICE: { path: '/purch/vendor-invoices', keys: ['purch.view', 'fin.view'] },
  OPENING_AP: { path: '/purch/vendor-invoices', keys: ['purch.view', 'fin.view'] },
  VENDOR_PAYMENT: { path: '/purch/vendor-payments', keys: ['purch.view', 'fin.view'] },
  DEBIT_NOTE: { path: '/purch/debit-notes', keys: ['purch.view', 'fin.view'] },
  PROD_ORDER: { path: '/prod/orders', keys: ['prod.view'] },
  DELIVERY_ORDER: { path: '/sales/delivery-orders', keys: ['fg.view'] },
  RETURN_RECEIPT: { path: '/sales/customer-returns', keys: ['fg.view'] },
  QC_SAMPLE: { path: '/qc/samples', keys: ['qc.view'] },
  SALES_INVOICE: { path: '/fin/sales-invoices', keys: ['fin.view'] },
  OPENING_AR: { path: '/fin/sales-invoices', keys: ['fin.view'] },
  TOLL_INVOICE: { path: '/fin/sales-invoices', keys: ['fin.view'] },
  CREDIT_NOTE: { path: '/fin/credit-notes', keys: ['fin.view'] },
  CUSTOMER_RECEIPT: { path: '/fin/customer-receipts', keys: ['fin.view'] },
  FIXED_ASSET: { path: '/fin/assets', keys: ['fin.view'] },
};

function SourceLink({ row }: { row: ReportRow }) {
  const { can } = useAuth();
  const source = row.source;
  const page = source && sourcePages[source.type];
  const label = row.cells.source ?? '';
  if (source?.id && page?.keys.some(can)) return <Link to={`${page.path}?id=${source.id}`}>{label}</Link>;
  if (source?.journalId && can('fin.view')) return <Link to={`/fin/journals?id=${source.journalId}`}>{label}</Link>;
  return <>{label}</>;
}

function cellText(field: ReportColumn, row: ReportRow) {
  const value = row.cells[field.key] ?? '';
  return field.format === 'date' ? formatDate(value) : value;
}

export function FinanceReportsPage() {
  const [search, setSearch] = useSearchParams();
  const { can } = useAuth();
  const available = reports.filter(({ value }) => value !== 'batch-cost' || can('fin.costing.view'));
  const selected = available.find(({ value }) => value === search.get('report')) ?? available[0]!;
  return (
    <>
      <PageHeader title="Reports" extra={<Select aria-label="Report" style={{ width: 240 }} options={available}
        value={selected.value} onChange={(report) => setSearch({ report })} />} />
      <ReportView key={selected.value} report={selected.value} title={selected.label} showPeriods={can('fin.view')} />
    </>
  );
}

function ReportView({ report, title, showPeriods }: { report: FinanceReport; title: string; showPeriods: boolean }) {
  const today = companyToday();
  const [params] = useSearchParams();
  const dateParam = (key: string) => {
    const value = params.get(key) ?? undefined;
    return /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') ? value : undefined;
  };
  const endDate = dateParam('to') ?? today;
  const [filters, setFilters] = useState<FinanceReportQuery>({
    from: dateParam('from') ?? `${endDate.slice(0, 7)}-01`, to: endDate, accountId: params.get('accountId') ?? undefined,
    itemId: params.get('itemId') ?? undefined,
  });
  const [exporting, setExporting] = useState(false);
  const { message } = App.useApp();
  const valuation = report === 'inventory-valuation';
  const stock = report === 'stock-ledger';
  const asOf = report === 'balance-sheet' || valuation || report === 'fixed-asset-register';
  const gl = report === 'general-ledger';
  const periods = useQuery({
    queryKey: ['core', 'periods'], queryFn: () => api<FiscalPeriodDto[]>('/core/fiscal-periods'), enabled: showPeriods,
  });
  const reportQuery = buildQuery(filters);
  const ready = !!filters.to && (asOf || !!filters.from) && (!gl || !!filters.accountId) && (!stock || !!filters.itemId || !!filters.lotId);
  const result = useQuery({ queryKey: ['fin', 'reports', report, reportQuery], enabled: ready,
    queryFn: () => api<FinanceReportResult>(`/fin/reports/${report}${reportQuery}`) });
  const data = result.data;
  const update = (values: Partial<FinanceReportQuery>) => setFilters((old) => ({ ...old, ...values }));
  async function exportReport() {
    if (!data) return;
    setExporting(true);
    try {
      await downloadExcel(exportFileName(title, filters.to ?? today), title, data.columns.map((field) => ({
        title: field.title,
        value: (row: ReportRow) => cellText(field, row),
        format: field.format === 'date' ? 'text' : field.format,
      })), data.rows);
    } catch (err) {
      void message.error(errorText(err));
    } finally {
      setExporting(false);
    }
  }
  return (
    <Card title={title} extra={<Button disabled={!data} loading={exporting} onClick={() => void exportReport()}>Export Excel</Button>}>
      <Space wrap style={{ marginBottom: 16 }}>
        {showPeriods && <Select aria-label="Fiscal period" placeholder="Fiscal period" style={{ minWidth: 160 }}
          options={periods.data?.map((p) => ({ value: p.id, label: p.name }))}
          onChange={(id) => {
            const period = periods.data?.find((row) => row.id === id);
            if (period) update({ from: asOf ? undefined : period.startDate, to: period.endDate });
          }} />}
        {asOf
          ? <DatePicker aria-label="As of" placeholder="As of" format="DD-MM-YYYY" value={filters.to ? dayjs(filters.to) : null}
              onChange={(date) => update({ from: undefined, to: date?.format('YYYY-MM-DD') })} />
          : <DatePicker.RangePicker aria-label="Report period" format="DD-MM-YYYY"
              value={[filters.from ? dayjs(filters.from) : null, filters.to ? dayjs(filters.to) : null]}
              onChange={(range) => update({ from: range?.[0]?.format('YYYY-MM-DD'), to: range?.[1]?.format('YYYY-MM-DD') })} />}
        {report === 'balance-sheet' && <DatePicker aria-label="Comparison date" placeholder="Comparison date" format="DD-MM-YYYY"
          onChange={(date) => update({ compareTo: date?.format('YYYY-MM-DD') })} />}
        {report === 'profit-loss' && <DatePicker.RangePicker aria-label="Comparison period"
          placeholder={['Comparison from', 'Comparison to']} format="DD-MM-YYYY"
          onChange={(range) => update({ compareFrom: range?.[0]?.format('YYYY-MM-DD'), compareTo: range?.[1]?.format('YYYY-MM-DD') })} />}
        {(stock || valuation) && <span style={{ width: 220 }}><RefSelect path="/master/items"
          placeholder={stock ? 'Select item' : 'All items'} aria-label="Item" value={filters.itemId}
          onChange={(itemId) => update({ itemId, lotId: undefined })} /></span>}
        {(stock || valuation) && <span style={{ width: 200 }}><RefSelect path="/fin/report-lots"
          params={filters.itemId ? { itemId: filters.itemId } : {}} placeholder="All lots" aria-label="Lot"
          value={filters.lotId} onChange={(lotId) => update({ lotId })} /></span>}
        {valuation && <span style={{ width: 220 }}><RefSelect path="/master/locations"
          placeholder="All locations" aria-label="Location" value={filters.locationId}
          onChange={(locationId) => update({ locationId })} /></span>}
        {report === 'batch-cost' && <span style={{ width: 220 }}><RefSelect path="/fin/report-batches" placeholder="All batches"
          aria-label="Batch" value={filters.batchId} onChange={(batchId) => update({ batchId })} /></span>}
        {gl && <span style={{ width: 220 }}><RefSelect path="/fin/accounts" placeholder="Select account"
          aria-label="Account" value={filters.accountId} onChange={(accountId) => update({ accountId })} /></span>}
        {(gl || report === 'profit-loss') && <span style={{ width: 200 }}><RefSelect path="/fin/cost-centers"
          placeholder="All cost centres" aria-label="Cost centre" value={filters.costCenterId}
          onChange={(costCenterId) => update({ costCenterId })} /></span>}
      </Space>
      {stock && !filters.itemId && !filters.lotId && <Typography.Paragraph>Select an item or lot to see stock movements.</Typography.Paragraph>}
      {gl && !filters.accountId && <Typography.Paragraph>Select an account to see its transactions.</Typography.Paragraph>}
      {result.isError && <Alert type="error" message={errorText(result.error)} showIcon />}
      <Table<ReportRow> size="small" rowKey="key" loading={result.isFetching} dataSource={data?.rows ?? []}
        scroll={{ x: 'max-content' }} pagination={{ defaultPageSize: 50, showSizeChanger: true }}
        columns={data?.columns.map((field) => ({
          key: field.key, title: field.title, align: field.format === 'money' || field.format === 'quantity' ? 'right' : 'left',
          render: (_: unknown, row: ReportRow) => {
            if (field.key === 'source') return <SourceLink row={row} />;
            const raw = cellText(field, row);
            if (!raw) return '';
            const display = field.format === 'money' ? formatDecimal(raw, 2) : field.format === 'quantity' ? formatDecimal(raw, 4) : raw;
            if (row.key === 'difference' && field.format === 'money' && display !== '0.00') {
              return <Typography.Text strong type="danger">{display}</Typography.Text>;
            }
            return row.summary ? <strong>{display}</strong> : display;
          },
        }))} />
    </Card>
  );
}
