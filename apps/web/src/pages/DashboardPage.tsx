import { Alert, Button, Card, Col, DatePicker, Descriptions, Empty, Row, Segmented, Space, Spin, Table, Typography } from 'antd';
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import dayjs from 'dayjs';
import { DashboardQuery, type DashboardAmount, type DashboardLot, type ManagementDashboard, type Page, type PermissionKey, type SlowStockItem } from '@albert/shared';
import { api, errorText } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../components/PageHeader';
import { formatDate, formatDateTime, formatDecimal, formatPKR } from '../lib/format';
import { buildQuery } from '../lib/query';

interface Panel { key: string; title: string; primary: ReactNode; detail: ReactNode }
const stats = (rows: readonly (readonly [string, ReactNode])[]) =>
  <Descriptions size="small" column={1} items={rows.map(([label, children]) => ({ key: label, label, children }))} />;

function SegmentTable({ segments }: { segments: NonNullable<ManagementDashboard['salesSegments']> }) {
  const [segment, setSegment] = useState<keyof typeof segments>('category');
  return <Space direction="vertical" style={{ width: '100%' }}>
    <Segmented value={segment} onChange={setSegment} options={[
      { label: 'Product category', value: 'category' }, { label: 'Product', value: 'product' }, { label: 'Customer', value: 'customer' },
    ]} />
    <Table<DashboardAmount> key={segment} rowKey="id" size="small" dataSource={segments[segment]} pagination={{ pageSize: 10 }} columns={[
      { title: 'Segment', dataIndex: 'name' }, { title: 'Net sales', render: (_, row) => formatPKR(row.amount) },
    ]} />
  </Space>;
}

function LotTable({ kind }: { kind: 'expiry' | 'retest' }) {
  const { user } = useAuth();
  const [page,setPage] = useState(1);
  const lots = useQuery({ queryKey: ['dashboard-lots',user?.id,kind,page],
    queryFn: () => api<Page<DashboardLot>>(`/dashboard/lots?kind=${kind}&page=${page}`) });
  if (lots.isError) return <Alert type="error" showIcon message={errorText(lots.error)} />;
  return <Table<DashboardLot> size="small" rowKey="id" loading={lots.isFetching} dataSource={lots.data?.items ?? []}
    pagination={{ current:page, pageSize:lots.data?.pageSize ?? 25, total:lots.data?.total, onChange:setPage, showSizeChanger:false }} columns={[
    { title: 'Lot', render: (_, lot) => <Link to={`/quality/lots?id=${lot.id}`}>{lot.number}</Link> },
    { title: 'Item', dataIndex: 'name' }, { title: 'Date', render: (_, lot) => formatDate(lot.date) },
    { title: 'Quantity', render: (_, lot) => lot.qty ? `${formatDecimal(lot.qty, 4)} ${lot.unit ?? ''}` : '' },
    { title: 'Value', render: (_, lot) => lot.value ? formatPKR(lot.value) : '' },
  ]} />;
}

function SlowStockTable() {
  const { user } = useAuth();
  const [page, setPage] = useState(1);
  const q = useQuery({ queryKey: ['dashboard-slow-stock', user?.id, page],
    queryFn: () => api<Page<SlowStockItem>>(`/dashboard/slow-stock?page=${page}`) });
  if (q.isError) return <Alert type="error" showIcon message={errorText(q.error)} />;
  return <Table<SlowStockItem> rowKey="id" size="small" loading={q.isFetching} dataSource={q.data?.items ?? []}
    pagination={{ current: page, total: q.data?.total, pageSize: 25, onChange: setPage, showSizeChanger: false }}
    columns={[
      { title: 'Item', render: (_, row) => `${row.code} ${row.name}` },
      { title: 'On hand', render: (_, row) => `${formatDecimal(row.qty, 4)} ${row.unit}` },
      { title: 'Last movement', render: (_, row) => formatDate(row.lastMoved) },
    ]} />;
}

function dashboardPanels(d: ManagementDashboard, can: (key: PermissionKey) => boolean): Panel[] {
  const panels: Panel[] = [];
  const add = (key: string, title: string, primary: ReactNode, detail: ReactNode) => panels.push({ key, title, primary, detail });
  const link = (permission: PermissionKey, path: string, label: string) => can(permission) ? <Link to={path}>{label}</Link> : null;
  if (d.sales) add('sales', 'Net sales', stats([['Today',formatPKR(d.sales.today)],['Month to date',formatPKR(d.sales.month)],['Fiscal year to date',formatPKR(d.sales.year)]]),
    <><Typography.Title level={5}>Top customers this month</Typography.Title>
      {stats(d.sales.top.map((r) => [r.name, can('fin.report.view') ? <Link to={`/fin/customer-ledger?customerId=${r.id}`}>{formatPKR(r.amount)}</Link> : formatPKR(r.amount)]))}
      {link('fin.view','/fin/sales-invoices','Sales invoices')} {link('fin.view','/fin/credit-notes','Credit notes')}</>);
  if (d.cash) add('cash', 'Bank balances', stats(d.cash.map((r) => [`${r.code} ${r.name}`, formatPKR(r.amount)])),
    stats(d.cash.map((r) => [r.name,<Link to={`/fin/reports?report=general-ledger&accountId=${r.id}`}>{formatPKR(r.amount)}</Link>])));
  if (d.receivables) add('ar','Receivables',stats([['Open invoices',formatPKR(d.receivables.total)],['Overdue',formatPKR(d.receivables.overdue)]]),
    <>{stats(d.receivables.buckets.map((value,i) => [['0–30','31–60','61–90','90+'][i]!, formatPKR(value)]))}
      <Link to="/fin/ar-ageing">AR ageing report</Link></>);
  if (d.creditHold) add('credit','Customers on credit hold',d.creditHold.length,
    <>{stats(d.creditHold.map((r) => [r.name, `${r.count} open orders`]))}<Link to="/sales/credit-hold">Credit-hold orders</Link></>);
  if (d.payables) add('ap','Payables',stats([['Total',formatPKR(d.payables.total)],['Due in the next 7 days',formatPKR(d.payables.dueSoon)],['Overdue',formatPKR(d.payables.overdue)]]),
    <Link to="/purch/ap-ageing">AP ageing report</Link>);
  if (d.overdueGatePasses !== undefined) add('gate-passes', 'Gate passes awaiting a GRN', d.overdueGatePasses,
    <Link to="/purch/igps?overdue=true">Overdue inward gate passes</Link>);
  const periodQuery = new URLSearchParams(d.period).toString();
  const ranked = (rows: DashboardAmount[]) => rows.length ? stats(rows.map((r) => [r.name, formatPKR(r.amount)]))
    : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No posted activity in this period" />;
  if (d.topVendors) add('vendors', 'Top 5 vendors by purchase value', ranked(d.topVendors),
    <Space wrap><Link to="/purch/vendor-invoices">Vendor invoices</Link><Link to="/purch/debit-notes">Vendor debit notes</Link></Space>);
  if (d.minimumStock) add('minimum-stock', 'Items at or below minimum stock', d.minimumStock.length,
    <><Table size="small" rowKey="id" dataSource={d.minimumStock} pagination={{ pageSize: 10 }} columns={[
      { title: 'Item', render: (_, row) => can('fin.report.view') ?
        <Link to={`/fin/reports?report=inventory-valuation&itemId=${row.id}&to=${d.asOf}`}>{row.code} {row.name}</Link> : `${row.code} ${row.name}` },
      { title: 'On hand', render: (_, row) => `${formatDecimal(row.qty, 4)} ${row.unit}` },
      { title: 'Minimum', render: (_, row) => `${formatDecimal(row.minimum, 4)} ${row.unit}` },
    ]} />{link('master.view', '/master/items', 'Item master')}</>);
  if (d.salesSegments) add('segments', 'Sales by segment', ranked(d.salesSegments.category.slice(0, 5)),
    <SegmentTable segments={d.salesSegments} />);
  if (d.balanceSheet) add('balance-sheet', 'Current balance sheet', stats([
    ['Total assets', formatPKR(d.balanceSheet.assets)], ['Total liabilities', formatPKR(d.balanceSheet.liabilities)], ['Total equity', formatPKR(d.balanceSheet.equity)],
  ]), <Link to={`/fin/reports?report=balance-sheet&to=${d.asOf}`}>Balance sheet report</Link>);
  if (d.topExpenses) add('expenses', 'Top 5 expenses', ranked(d.topExpenses),
    <Space wrap><Link to={`/fin/reports?report=profit-loss&${periodQuery}`}>Profit &amp; loss report</Link>
      {d.topExpenses.map((r) => <Link key={r.id} to={`/fin/reports?report=general-ledger&accountId=${r.id}&${periodQuery}`}>{r.code} {r.name} ledger</Link>)}
    </Space>);
  if (d.inventory) {
    const inventory = d.inventory;
    if (inventory.categories) add('inventory','Inventory value',stats([['Stock ledger',formatPKR(inventory.total)],['Inventory GL',formatPKR(inventory.gl)]]),
      <>{inventory.total !== inventory.gl && <Alert type="error" showIcon message="Stock valuation differs from the inventory GL" />}
        {stats([...new Set(['RM','PM','API','FG',...Object.keys(inventory.categories)])].map((kind) => [kind,formatPKR(inventory.categories?.[kind] ?? '0')]))}
        <Link to="/fin/reports?report=inventory-valuation">Inventory valuation report</Link></>);
    add('expiry',`Expiring within ${inventory.expiringDays ?? 90} days`,stats([['Lots',inventory.expiringCount], ...(inventory.expiringValue ? [['Value',formatPKR(inventory.expiringValue)] as const] : [])]),
      <LotTable kind="expiry" />);
    add('retest','Retest due',inventory.retestCount,<LotTable kind="retest" />);
  }
  if (d.slowStock) add('slow-stock',`No stock movement in ${d.slowStock.days} days`,d.slowStock.count,<SlowStockTable />);
  if (d.batches) add('batches','Batch pipeline',stats([['Planned',d.batches.planned],['In process',d.batches.inProcess],['Awaiting QA',d.batches.awaitingQa],['Released this month',d.batches.released]]),
    <Link to="/prod/orders">Production orders</Link>);
  if (d.qc) add('qc','Quality control',stats([['Waiting for sampling',d.qc.samples],['Open OOS',d.qc.oos]]),
    <Space><Link to="/qc/samples">Sample queue</Link><Link to="/qc/oos">OOS investigations</Link></Space>);
  if (d.deviations !== undefined) add('deviations','Open deviations',d.deviations,<Link to="/qa/deviations">Deviation register</Link>);
  if (d.approvals) add('approvals','Waiting approvals',d.approvals.reduce((n,r) => n+r.underTwoDays+r.twoToSevenDays+r.overSevenDays,0),
    <><Table size="small" rowKey="type" pagination={false} dataSource={d.approvals} columns={[
      { title:'Document type',dataIndex:'type' }, { title:'Under 2 days',dataIndex:'underTwoDays' },
      { title:'2–7 days',dataIndex:'twoToSevenDays' }, { title:'Over 7 days',dataIndex:'overSevenDays' },
    ]} />{link('core.approval.inbox','/approvals','My approvals')}</>);
  if (d.reopened) add('reopened','Periods reopened in the last 30 days',d.reopened.length,
    <><Table size="small" rowKey={(r) => `${r.id}:${r.at}`} dataSource={d.reopened} columns={[
      { title:'Period',dataIndex:'name' }, { title:'Reopened at',render:(_,r) => formatDateTime(r.at) },
      { title:'Reopened by',dataIndex:'by' }, { title:'Reason',dataIndex:'reason' },
    ]} /><Link to="/fiscal-periods">Fiscal periods</Link></>);
  if (d.fbrFailed !== undefined) add('alerts','Finance alerts',stats([['Failed FBR submissions',d.fbrFailed],['Unconfirmed tax rates',d.taxUnconfirmed],['Placeholder accounts in use',d.placeholdersInUse]]),
    <Space wrap><Link to="/fin/fbr-submissions?status=FAILED">Failed FBR submissions</Link>
      {link('master.view','/master/tax-codes','Tax and WHT codes')}<Link to="/fin/accounts">Chart of accounts</Link></Space>);
  return panels;
}

export function DashboardPage() {
  const { can, user } = useAuth();
  const [search, setSearch] = useSearchParams();
  const filters = DashboardQuery.safeParse({ from: search.get('from') ?? undefined, to: search.get('to') ?? undefined });
  const period = buildQuery(filters.success ? filters.data : {});
  const q = useQuery({ queryKey: ['dashboard', user?.id, period], queryFn: () => api<ManagementDashboard>(`/dashboard${period}`), refetchOnMount: 'always' });
  if (q.isPending) return <Spin />;
  if (q.isError) return <Alert type="error" showIcon message={errorText(q.error)} />;
  const panels = dashboardPanels(q.data, can);
  const selected = panels.find((p) => p.key === search.get('panel'));
  const panelPath = (key?: string) => {
    const next = new URLSearchParams(search);
    if (key) next.set('panel', key);
    else next.delete('panel');
    return `/?${next}`;
  };
  return <>
    <PageHeader title={selected?.title ?? 'Dashboard'} extra={selected ? <Link to={panelPath()}>Back to dashboard</Link> : <Button loading={q.isFetching} onClick={() => void q.refetch()}>Refresh</Button>}>
      As of {formatDate(q.data.asOf)}
    </PageHeader>
    {(q.data.topVendors || q.data.salesSegments || q.data.topExpenses) && <Space wrap style={{ marginBottom: 16 }}>
      <Typography.Text id="dashboard-period-label">Purchase, sales segments and expense period</Typography.Text>
      <DatePicker.RangePicker aria-labelledby="dashboard-period-label" format="DD-MM-YYYY"
        value={[dayjs(q.data.period.from), dayjs(q.data.period.to)]}
        onChange={(range) => {
          const next = new URLSearchParams(search);
          if (range?.[0] && range[1]) {
            next.set('from', range[0].format('YYYY-MM-DD'));
            next.set('to', range[1].format('YYYY-MM-DD'));
          } else {
            next.delete('from');
            next.delete('to');
          }
          setSearch(next);
        }} />
    </Space>}
    {selected ? <Card>{selected.primary}{selected.detail}</Card> : panels.length ? (
      <Row gutter={[16,16]}>{panels.map((p) => <Col xs={24} md={12} xl={8} key={p.key}>
        <Card title={<Link to={panelPath(p.key)}>{p.title}</Link>} style={{height:'100%'}}>
          {typeof p.primary === 'number' ? <Typography.Title level={3}>{p.primary}</Typography.Title> : p.primary}
        </Card>
      </Col>)}</Row>
    ) : <Empty description="Your roles do not grant access to dashboard reports." />}
  </>;
}
