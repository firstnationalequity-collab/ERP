import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Select, Space, Table } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { departmentReports, type FinanceReportResult, type ReportRow } from '@albert/shared';
import { api, errorText } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../components/PageHeader';
import { downloadExcel, exportFileName } from '../lib/excel';
import { companyToday, formatDate, formatDecimal, toBusinessDate } from '../lib/format';

const links = {
  PO: { href: '/purch/orders', permission: 'purch.view' },
  SO: { href: '/sales/orders', permission: 'sales.view' },
  PROD_ORDER: { href: '/prod/orders', permission: 'prod.view' },
  SALES_INVOICE: { href: '/fin/sales-invoices', permission: 'fin.view' },
  TOLL_INVOICE: { href: '/fin/sales-invoices', permission: 'fin.view' },
  CREDIT_NOTE: { href: '/fin/credit-notes', permission: 'fin.view' },
  CUSTOMER_RECEIPT: { href: '/fin/customer-receipts', permission: 'fin.view' },
  VENDOR_INVOICE: { href: '/purch/vendor-invoices', permission: 'fin.view' },
  VENDOR_PAYMENT: { href: '/purch/vendor-payments', permission: 'fin.view' },
  DEBIT_NOTE: { href: '/purch/debit-notes', permission: 'fin.view' },
  LANDED_COST: { href: '/purch/landed-costs', permission: 'purch.view' },
} as const;

function SourceCell({ row }: { row: ReportRow }) {
  const { can } = useAuth();
  const source = row.source;
  const target = source && links[source.type as keyof typeof links];
  return source?.id && target && can(target.permission)
    ? <Link to={`${target.href}?id=${source.id}`}>{row.cells.source}</Link>
    : <>{row.cells.source}</>;
}

export function DepartmentReportsPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const options = departmentReports.filter((report) => can(report.permission));
  const active = options.find((report) => report.id === params.get('report')) ?? options[0];
  const date = companyToday();
  const [from, setFrom] = useState(`${date.slice(0, 7)}-01`);
  const [to, setTo] = useState(date);
  const [exporting, setExporting] = useState(false);
  const { message } = App.useApp();
  const selected = active?.id;
  const query = useQuery({
    queryKey: ['department-reports', selected, from, to], enabled: !!selected && !!from && !!to && from <= to,
    queryFn: () => api<FinanceReportResult>(`/department-reports/${selected}?${new URLSearchParams({ from, to })}`),
  });
  const columns = query.data?.columns ?? [];
  const rows = query.data?.rows ?? [];
  const exportReport = async () => {
    if (!active || !query.data) return;
    setExporting(true);
    try {
      await downloadExcel(exportFileName(active.title, date), active.title, columns.map(({ key, title, format }) => ({
        title, format: format === 'date' ? 'text' : format,
        value: (row: ReportRow) => format === 'date' ? formatDate(row.cells[key]) : row.cells[key] ?? '',
      })), rows);
    } catch (err) { void message.error(errorText(err)); } finally { setExporting(false); }
  };
  return <>
    <PageHeader title={active?.title ?? 'Department reports'} extra={<Button disabled={!query.data || !rows.length} loading={exporting}
      onClick={() => void exportReport()}>Export Excel</Button>} />
    <Space wrap style={{ marginBottom: 12 }}>
      <Select aria-label="Report" style={{ width: 300 }} value={selected}
        options={options.map((option) => ({ value: option.id, label: option.title }))}
        onChange={(report) => setParams({ report })} />
      <label>From <DatePicker value={from ? dayjs(from) : null} onChange={(value) => setFrom(value ? toBusinessDate(value) : '')} format="DD-MM-YYYY" /></label>
      <label>To <DatePicker value={to ? dayjs(to) : null} onChange={(value) => setTo(value ? toBusinessDate(value) : '')} format="DD-MM-YYYY" /></label>
    </Space>
    {from && to && from > to && <Alert type="error" message="Choose an end date on or after the start date." />}
    {query.isError && <Alert type="error" message={errorText(query.error)} />}
    <Table<ReportRow> rowKey="key" loading={query.isFetching} size="small" scroll={{ x: 'max-content' }}
      dataSource={rows} pagination={{ defaultPageSize: 25 }}
      columns={columns.map((field) => ({
        key: field.key, title: field.title,
        render: (_, row) => {
          const value = row.cells[field.key] ?? '';
          if (field.key === 'source') return <SourceCell row={row} />;
          const displayed = field.format === 'date' ? formatDate(value)
            : value && field.format === 'money' ? formatDecimal(value)
            : value && field.format === 'quantity' ? formatDecimal(value, 4)
            : value;
          return row.summary ? <strong>{displayed}</strong> : displayed;
        },
      }))} />
  </>;
}
