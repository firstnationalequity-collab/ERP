import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, App, Button, Input, Space, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { api, errorText } from '../../api/client';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { downloadExcel, exportFileName, type ExportColumn } from '../../lib/excel';
import { companyToday, formatDate, formatPKR } from '../../lib/format';

type LedgerRow = { id: string; date: string; journalNo: string; narration: string; debit: string; credit: string; balance: string };
type AgeingRow = { id: string; customerName: string; docNo: string; dueDate: string; daysPastDue: number; open: string; bucket: string };
type Advance = { customerId: string; customerName: string; amount: string };
type Ledger = { total: string; rows: LedgerRow[] };
type Ageing = { rows: AgeingRow[]; totals: { bucket: string; amount: string }[]; advances: Advance[] };

const ledgerColumns: ExportColumn<LedgerRow>[] = [
  { title: 'Date', value: (row) => formatDate(row.date) }, { title: 'Journal', value: (row) => row.journalNo },
  { title: 'Narration', value: (row) => row.narration }, { title: 'Debit PKR', value: (row) => row.debit, format: 'money' },
  { title: 'Credit PKR', value: (row) => row.credit, format: 'money' }, { title: 'Balance PKR', value: (row) => row.balance, format: 'money' },
];
const ageingColumns: ExportColumn<AgeingRow>[] = [
  { title: 'Customer', value: (row) => row.customerName }, { title: 'Invoice', value: (row) => row.docNo },
  { title: 'Due date', value: (row) => row.dueDate ? formatDate(row.dueDate) : '' }, { title: 'Bucket', value: (row) => row.bucket },
  { title: 'Open PKR', value: (row) => row.open, format: 'money' },
];

export function ArReportsPage({ report }: { report: 'customer-ledger' | 'ar-ageing' }) {
  const [params] = useSearchParams();
  const [customer, setCustomer] = useState<string | undefined>(params.get('customerId') ?? undefined);
  const [asOf, setAsOf] = useState(companyToday);
  const [exporting, setExporting] = useState(false);
  const { message } = App.useApp();
  const title = report === 'customer-ledger' ? 'Customer ledger' : 'AR ageing';
  const query = new URLSearchParams({ asOf, ...(customer ? { customerId: customer } : {}) });
  const ledger = useQuery({ queryKey: ['ar', 'customer-ledger', customer, asOf], enabled: report === 'customer-ledger' && !!customer && !!asOf,
    queryFn: () => api<Ledger>(`/fin/customer-ledger?${query}`) });
  const ageing = useQuery({ queryKey: ['ar', 'ar-ageing', customer, asOf], enabled: report === 'ar-ageing' && !!asOf,
    queryFn: () => api<Ageing>(`/fin/ar-ageing?${query}`) });
  const ledgerData = report === 'customer-ledger' ? ledger.data : undefined;
  const ageingData = report === 'ar-ageing' ? ageing.data : undefined;
  const failure = report === 'customer-ledger' ? ledger.error : ageing.error;
  return <Space direction="vertical" style={{ width: '100%' }}>
    <PageHeader title={title} />
    <Space wrap>
      <span style={{ width: 250 }}><RefSelect path="/master/customers" aria-label="Customer" placeholder={report === 'ar-ageing' ? 'All customers' : 'Select customer'} value={customer} onChange={setCustomer} /></span>
      <Input type="date" aria-label="As of" max={companyToday()} value={asOf} onChange={(e) => setAsOf(e.target.value)} />
      <Button loading={exporting} disabled={!ledgerData && !ageingData} onClick={async () => {
        setExporting(true);
        try {
          if (ledgerData) await downloadExcel(exportFileName(title, asOf), title, ledgerColumns, ledgerData.rows);
          if (ageingData) {
            const advances = ageingData.advances.map((row) => ({ id: row.customerId, customerName: row.customerName, docNo: '', dueDate: '',
              daysPastDue: 0, open: `-${row.amount}`, bucket: 'Customer advance' }));
            await downloadExcel(exportFileName(title, asOf), title, ageingColumns, [...ageingData.rows, ...advances]);
          }
        } catch (err) { void message.error(errorText(err)); } finally { setExporting(false); }
      }}>Export Excel</Button>
    </Space>
    {failure && <Alert type="error" message={errorText(failure)} />}
    {report === 'customer-ledger' && <>
      {ledgerData && <Typography.Text strong>AR balance {formatPKR(ledgerData.total)}</Typography.Text>}
      <Table<LedgerRow> loading={ledger.isFetching} rowKey="id" dataSource={ledgerData?.rows} columns={ledgerColumns.map((col) => ({
        title: col.title, render: (_: unknown, row: LedgerRow) => col.format === 'money' ? formatPKR(col.value(row)) : col.value(row),
      }))} />
    </>}
    {report === 'ar-ageing' && <>
      <Space wrap>{ageingData?.totals.map((row) => <Typography.Text key={row.bucket} strong>{row.bucket} days · {formatPKR(row.amount)}</Typography.Text>)}</Space>
      <Table<AgeingRow> loading={ageing.isFetching} rowKey="id" dataSource={ageingData?.rows} columns={ageingColumns.map((col) => ({
        title: col.title, render: (_: unknown, row: AgeingRow) => col.format === 'money' ? formatPKR(col.value(row)) : col.value(row),
      }))} />
      {!!ageingData?.advances.length && <>
        <Typography.Title level={5}>Customer advances</Typography.Title>
        <Table<Advance> rowKey="customerId" dataSource={ageingData.advances} columns={[
          { title: 'Customer', dataIndex: 'customerName' }, { title: 'Advance', render: (_, row) => formatPKR(row.amount) },
        ]} />
      </>}
    </>}
  </Space>;
}
