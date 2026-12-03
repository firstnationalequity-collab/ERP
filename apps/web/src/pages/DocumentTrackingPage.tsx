import { Alert, App, Button, DatePicker, Input, Select, Space, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import dayjs from 'dayjs';
import type { Page, PermissionKey, TrackingQuery, TrackingRow } from '@albert/shared';
import { api, errorText } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../components/PageHeader';
import { StatusTag } from '../components/StatusTag';
import { downloadExcel, EXPORT_MAX_ROWS, exportFileName, type ExportColumn } from '../lib/excel';
import { companyToday, formatDate, formatDecimal } from '../lib/format';

const procurement = ['pr', 'po', 'igp', 'grn', 'qc', 'invoice', 'payment'];
const sales = ['quotation', 'so', 'do', 'invoice', 'receipt'];
const labels: Record<string, string> = {
  pr: 'Requisition', po: 'PO', igp: 'Gate pass', grn: 'GRN', qc: 'QC result', invoice: 'Invoice', payment: 'Payment',
  quotation: 'Quotation', so: 'Sales order', do: 'Delivery order', receipt: 'Receipt',
};
const sourceLinks: Record<string, { permission: PermissionKey; path: string }> = {
  pr: { permission: 'purch.view', path: '/purch/prs' },
  po: { permission: 'purch.view', path: '/purch/pos' },
  grn: { permission: 'purch.view', path: '/purch/grns' },
  payment: { permission: 'purch.view', path: '/purch/vendor-payments' },
  so: { permission: 'sales.view', path: '/sales/orders' },
  do: { permission: 'fg.view', path: '/sales/delivery-orders' },
  receipt: { permission: 'fin.view', path: '/fin/customer-receipts' },
};
const viewLabels = { procurement: 'Procurement', sales: 'Sales', uninvoiced: 'Dispatched but not invoiced' };

export function DocumentTrackingPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const [range, setRange] = useState<[string, string]>(() => {
    const to = companyToday();
    return [dayjs(to).subtract(89, 'day').format('YYYY-MM-DD'), to];
  });
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const views: TrackingQuery['view'][] = [];
  if (can('purch.view')) views.push('procurement');
  if (can('sales.view') && (can('fg.view') || can('fin.view'))) views.push('sales', 'uninvoiced');
  const view = views.find((value) => value === params.get('view')) ?? views[0];
  const isProcurement = view === 'procurement';
  const isOutstanding = view === 'uninvoiced';
  const keys = isProcurement ? procurement : isOutstanding ? ['quotation', 'so', 'do'] : sales;
  const load = (index: number, size: number) => {
    const query = new URLSearchParams({ view: view ?? '', from: range[0], to: range[1], search, status,
      page: String(index), pageSize: String(size) });
    return api<Page<TrackingRow>>(`/document-tracking?${query}`);
  };
  const result = useQuery({ queryKey: ['document-tracking', view, range, search, status, page], enabled: !!view, queryFn: () => load(page, 25) });
  async function exportRows() {
    setExporting(true);
    try {
      const first = await load(1, 500);
      if (first.total > EXPORT_MAX_ROWS) throw new Error('Narrow the filters before exporting more than 20,000 rows.');
      const rows = [...first.items];
      for (let page = 2; page <= Math.ceil(first.total / 500); page++) rows.push(...(await load(page, 500)).items);
      const columns: ExportColumn<TrackingRow>[] = [
        { title: 'Party', value: (row) => row.party ?? '' }, { title: 'Item', value: (row) => row.item ?? '' },
        ...keys.flatMap((key) => [
          { title: labels[key]!, value: (row: TrackingRow) => row.stages[key]?.number ?? '' },
          { title: `${labels[key]} status`, value: (row: TrackingRow) => row.stages[key]?.status ?? '' },
          { title: `${labels[key]} date`, value: (row: TrackingRow) => formatDate(row.stages[key]?.date) },
        ]),
        ...(isOutstanding ? [{ title: 'Unbilled quantity', value: (row: TrackingRow) => row.unbilledQty ?? '', format: 'quantity' as const }] : []),
      ];
      await downloadExcel(exportFileName(viewLabels[view!], companyToday()), viewLabels[view!], columns, rows);
    } catch (error) { void message.error(errorText(error)); }
    finally { setExporting(false); }
  }
  if (!view) return <Alert type="warning" message="Your role does not have access to this report." />;
  return <>
    <PageHeader title="Document tracking" extra={<Button loading={exporting} onClick={() => void exportRows()}>Export Excel</Button>} />
    <Space wrap style={{ marginBottom: 16 }}>
      <Select aria-label="Report" value={view} options={views.map((value) => ({ value, label: viewLabels[value] }))}
        onChange={(value) => { setParams({ view: value }); setPage(1); }} />
      <DatePicker.RangePicker aria-label="Period" format="DD-MM-YYYY" allowClear={false} value={range.map((date) => dayjs(date)) as [dayjs.Dayjs, dayjs.Dayjs]}
        onChange={(value) => { if (value?.[0] && value[1]) { setRange([value[0].format('YYYY-MM-DD'), value[1].format('YYYY-MM-DD')]); setPage(1); } }} />
      <Input.Search aria-label="Document, party or item" placeholder="Document, party or item" maxLength={120} allowClear
        onSearch={(value) => { setSearch(value); setPage(1); }} />
      <Input.Search aria-label="Stage status" placeholder="Stage status" maxLength={40} allowClear onSearch={(value) => { setStatus(value); setPage(1); }} />
    </Space>
    {result.isError && <Alert type="error" showIcon message={errorText(result.error)} />}
    <Table<TrackingRow> rowKey="id" size="small" loading={result.isFetching} dataSource={result.data?.items ?? []} scroll={{ x: 'max-content' }}
      pagination={{ current: page, pageSize: 25, total: result.data?.total, onChange: setPage, showSizeChanger: false }} columns={[
        { title: isProcurement ? 'Vendor' : 'Customer', dataIndex: 'party' }, { title: 'Item', dataIndex: 'item' },
        ...keys.map((key) => ({ title: labels[key], key, render: (_: unknown, row: TrackingRow) => {
          const stage = row.stages[key];
          if (!stage) return null;
          const link = key === 'invoice' ? (isProcurement
            ? { permission: 'purch.view' as const, path: '/purch/vendor-invoices' }
            : { permission: 'fin.view' as const, path: '/fin/sales-invoices' }) : sourceLinks[key];
          return <Space direction="vertical" size={2}>
            {link && can(link.permission) ? <Link to={`${link.path}?id=${stage.id}`}>{stage.number}</Link> : stage.number}
            <StatusTag status={stage.status} />
            <Typography.Text type="secondary">{formatDate(stage.date)}</Typography.Text>
          </Space>;
        } })),
        ...(isOutstanding ? [{ title: 'Unbilled quantity', render: (_: unknown, row: TrackingRow) => formatDecimal(row.unbilledQty, 4) }] : []),
      ]} />
  </>;
}
