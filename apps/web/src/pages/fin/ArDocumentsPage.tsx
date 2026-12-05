import { useState } from 'react';
import { useDocumentId } from '../../lib/useDocumentId';
import { Alert, App, Button, Drawer, Form, Input, Modal, Select, Space, Table, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CreateArCredit, CreateArInvoice, CreateArReceipt, type ArKind, type ArStatus, type ArPdfVersionDto, type FbrSubmissionDto, type PermissionKey } from '@albert/shared';
import { api, apiBlob, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { FinancialImpact } from '../../components/FinancialImpact';
import { saveBlob } from '../../lib/excel';
import { companyToday, formatDate, formatPKR } from '../../lib/format';

type Resource = 'sales-invoices' | 'credit-notes' | 'customer-receipts';
const resources: Record<Resource, { title: string; manage: PermissionKey; reverse: PermissionKey }> = {
  'sales-invoices': { title: 'Sales invoices', manage: 'fin.invoice.manage', reverse: 'fin.invoice.reverse' },
  'credit-notes': { title: 'Credit notes', manage: 'fin.invoice.manage', reverse: 'fin.credit_note.reverse' },
  'customer-receipts': { title: 'Customer receipts', manage: 'fin.receipt.manage', reverse: 'fin.receipt.reverse' },
};

interface Document {
  id: string; docNo: string; kind: ArKind; customerName: string; status: ArStatus;
  docDate: string; dueDate: string | null; total: string; fileName: string | null;
  origin: 'NATIVE' | 'OPENING'; legacyInvoiceNo: string | null; legacyOriginalPkr: string | null;
}
interface InvoiceLine {
  id: string; product: string; qty: string; net: string; tax: string;
  batches: { batchNo: string; lotNo: string }[];
  returns: { id: string; docNo: string; qty: string }[];
}
interface Detail extends Document {
  fbr: FbrSubmissionDto | null;
  pdfVersions: ArPdfVersionDto[];
  invoiceLines: InvoiceLine[];
  creditLines: { id: string; net: string; tax: string; qty: string | null }[];
  allocations: { id: string; invoiceId: string; amount: string }[];
  open: string | null; advance: string | null; reason: string | null;
  receivedAmount: string | null; whtAmount: string | null; bankReference: string | null;
}
interface Source { id: string; deliveryNo: string; orderNo: string; product: string; qty: string; ownerCustomerId: string | null }
interface Candidate { id: string; docNo: string; open: string; dueDate: string }
interface Bank { id: string; code: string; name: string }

function DateInput({ date, setDate }: { date: string; setDate: (value: string) => void }) {
  return <Form.Item label="Document date"><Input type="date" aria-label="Document date" max={companyToday()} value={date} onChange={(e) => setDate(e.target.value)} /></Form.Item>;
}

function InvoiceForm({ save, busy }: { save: (prepare: () => CreateArInvoice) => Promise<void>; busy: boolean }) {
  const [customer, setCustomer] = useState<string>();
  const [date, setDate] = useState(companyToday);
  const [selected, setSelected] = useState<string[]>([]);
  const sourceQuery = useQuery({ queryKey: ['ar', 'sources', customer], enabled: !!customer,
    queryFn: () => api<Source[]>(`/fin/invoice-sources?customerId=${customer}`) });
  const selectedRows = sourceQuery.data?.filter((row) => selected.includes(row.id)) ?? [];
  const mixed = new Set(selectedRows.map((row) => row.ownerCustomerId === null)).size > 1;
  return <Form layout="vertical" onFinish={() => save(() => CreateArInvoice.parse({ customerId: customer, date, deliveryLineIds: selected }))}>
    <Form.Item label="Customer"><RefSelect path="/master/customers" aria-label="Customer" value={customer} onChange={(id) => { setCustomer(id); setSelected([]); }} /></Form.Item>
    <DateInput date={date} setDate={setDate} />
    {sourceQuery.isError && <Alert type="error" message={errorText(sourceQuery.error)} />}
    {mixed && <Alert type="warning" message="Use separate invoices for own products and toll conversion." />}
    <Table<Source> size="small" rowKey="id" loading={sourceQuery.isFetching} dataSource={sourceQuery.data ?? []}
      rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys.map(String)) }}
      columns={[{ title: 'Delivery', dataIndex: 'deliveryNo' }, { title: 'Sales order', dataIndex: 'orderNo' },
        { title: 'Product', dataIndex: 'product' }, { title: 'Quantity', dataIndex: 'qty' },
        { title: 'Supply', render: (_, row) => row.ownerCustomerId ? 'Toll' : 'Own product' }]} />
    <Button htmlType="submit" type="primary" loading={busy} disabled={!customer || !date || !selected.length || mixed}>Create invoice draft</Button>
  </Form>;
}

type CreditLineForm = { key: number; kind: 'RETURN' | 'PRICE'; invoiceLineId?: string; returnReceiptId?: string; value: string };
const newCredit = (key: number): CreditLineForm => ({ key, kind: 'RETURN', value: '' });

function CreditForm({ save, busy }: { save: (prepare: () => CreateArCredit) => Promise<void>; busy: boolean }) {
  const [invoice, setInvoice] = useState<string>();
  const [search, setSearch] = useState('');
  const [date, setDate] = useState(companyToday);
  const [reason, setReason] = useState('');
  const [rows, setRows] = useState([newCredit(0)]);
  const invoices = useQuery({ queryKey: ['ar', 'sales-invoices', 'posted', search],
    queryFn: () => api<Document[]>(`/fin/sales-invoices?postedOnly=true&search=${encodeURIComponent(search)}`) });
  const detail = useQuery({ queryKey: ['ar', 'sales-invoices', invoice], enabled: !!invoice, queryFn: () => api<Detail>(`/fin/sales-invoices/${invoice}`) });
  const edit = (key: number, update: Partial<CreditLineForm>) => setRows((all) => all.map((row) => row.key === key ? { ...row, ...update } : row));
  return <Form layout="vertical" onFinish={() => save(() => CreateArCredit.parse({
    invoiceId: invoice, date, reason, lines: rows.map((row) => row.kind === 'RETURN'
      ? { kind: row.kind, invoiceLineId: row.invoiceLineId, returnReceiptId: row.returnReceiptId, qty: row.value }
      : { kind: row.kind, invoiceLineId: row.invoiceLineId, amount: row.value }),
  }))}>
    <Form.Item label="Posted invoice"><Select aria-label="Posted invoice" value={invoice} showSearch filterOption={false} onSearch={(value) => setSearch(value.slice(0, 80))} loading={invoices.isFetching}
      options={invoices.data?.filter((row) => row.status === 'POSTED' && row.origin !== 'OPENING').map((row) => ({ value: row.id, label: `${row.docNo} · ${row.customerName}` }))}
      onChange={(id: string) => { setInvoice(id); setRows([newCredit(0)]); }} /></Form.Item>
    <DateInput date={date} setDate={setDate} />
    {(invoices.isError || detail.isError) && <Alert type="error" message={errorText(invoices.error ?? detail.error)} />}
    {rows.map((row) => {
      const line = detail.data?.invoiceLines.find((entry) => entry.id === row.invoiceLineId);
      return <Space key={row.key} wrap align="start" style={{ marginBottom: 12 }}>
        <Select aria-label="Credit type" value={row.kind} options={[{ value: 'RETURN', label: 'Customer return' }, { value: 'PRICE', label: 'Price adjustment' }]}
          onChange={(kind: CreditLineForm['kind']) => edit(row.key, { kind, returnReceiptId: undefined, value: '' })} />
        <Select aria-label="Invoice line" placeholder="Invoice line" style={{ width: 205 }} value={row.invoiceLineId}
          options={detail.data?.invoiceLines.map((entry) => ({ value: entry.id, label: `${entry.product} · ${formatPKR(entry.net)}` }))}
          onChange={(invoiceLineId: string) => edit(row.key, { invoiceLineId, returnReceiptId: undefined })} />
        {row.kind === 'RETURN' && <Select aria-label="Return receipt" placeholder="Return receipt" style={{ width: 165 }} value={row.returnReceiptId}
          options={line?.returns.map((entry) => ({ value: entry.id, label: `${entry.docNo} · ${entry.qty}` }))}
          onChange={(returnReceiptId: string) => edit(row.key, { returnReceiptId })} />}
        <Input aria-label={row.kind === 'RETURN' ? 'Returned stock quantity' : 'Net credit PKR'} placeholder={row.kind === 'RETURN' ? 'Stock quantity' : 'Net credit PKR'}
          value={row.value} inputMode="decimal" onChange={(e) => edit(row.key, { value: e.target.value })} />
        <Button disabled={rows.length === 1} onClick={() => setRows((all) => all.filter((entry) => entry.key !== row.key))}>Remove</Button>
      </Space>;
    })}
    <Form.Item><Button disabled={!invoice} onClick={() => setRows((all) => [...all, newCredit(Math.max(...all.map((row) => row.key)) + 1)])}>Add credit line</Button></Form.Item>
    <Form.Item label="Reason"><Input.TextArea aria-label="Reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Form.Item>
    <Button htmlType="submit" type="primary" loading={busy} disabled={!invoice || !date || reason.trim().length < 3 || rows.some((row) => !row.invoiceLineId || !row.value || (row.kind === 'RETURN' && !row.returnReceiptId))}>Create credit draft</Button>
  </Form>;
}

function paisa(value: string): bigint {
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return 0n;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, '0'));
}
const amountText = (minor: bigint) => `${minor / 100n}.${(minor % 100n).toString().padStart(2, '0')}`;

function ReceiptForm({ save, busy }: { save: (prepare: () => CreateArReceipt) => Promise<void>; busy: boolean }) {
  const [customer, setCustomer] = useState<string>();
  const [date, setDate] = useState(companyToday);
  const [bank, setBank] = useState<string>();
  const [reference, setReference] = useState('');
  const [amount, setAmount] = useState('');
  const [wht, setWht] = useState('0');
  const [allocated, setAllocated] = useState<Record<string, string>>({});
  const banks = useQuery({ queryKey: ['ar', 'banks'], queryFn: () => api<Bank[]>('/fin/receipt-banks') });
  const proposal = useQuery({ queryKey: ['ar', 'proposal', customer, date], enabled: !!customer && !!date,
    queryFn: () => api<Candidate[]>(`/fin/receipt-proposal?customerId=${customer}&asOf=${date}`) });
  const gross = paisa(amount) + paisa(wht);
  const used = Object.values(allocated).reduce((sum, value) => sum + paisa(value), 0n);
  return <Form layout="vertical" onFinish={() => save(() => CreateArReceipt.parse({
    customerId: customer, date, bankAccountId: bank, bankReference: reference, amount, whtAmount: wht || '0',
    allocations: Object.entries(allocated).filter(([, value]) => value.trim() !== '' && !/^0+(\.0+)?$/.test(value.trim())).map(([invoiceId, amount]) => ({ invoiceId, amount })),
  }))}>
    <Form.Item label="Customer"><RefSelect path="/master/customers" aria-label="Customer" value={customer} onChange={(id) => { setCustomer(id); setAllocated({}); }} /></Form.Item>
    <DateInput date={date} setDate={(value) => { setDate(value); setAllocated({}); }} />
    <Form.Item label="Bank account"><Select aria-label="Bank account" value={bank} loading={banks.isFetching}
      options={banks.data?.map((row) => ({ value: row.id, label: `${row.code} · ${row.name}` }))} onChange={setBank} /></Form.Item>
    <Form.Item label="Bank reference"><Input aria-label="Bank reference" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Form.Item>
    <Space wrap>
      <Form.Item label="Amount received (PKR)"><Input aria-label="Amount received" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Form.Item>
      <Form.Item label="Customer WHT (PKR)"><Input aria-label="Customer WHT" inputMode="decimal" value={wht} onChange={(e) => setWht(e.target.value)} /></Form.Item>
    </Space>
    {(banks.isError || proposal.isError) && <Alert type="error" message={errorText(banks.error ?? proposal.error)} />}
    <Button disabled={!proposal.data?.length || gross <= 0n} onClick={() => {
      let left = gross;
      const values: Record<string, string> = {};
      for (const invoice of proposal.data ?? []) {
        const open = paisa(invoice.open);
        const take = open < left ? open : left;
        if (take > 0n) values[invoice.id] = amountText(take);
        left -= take;
      }
      setAllocated(values);
    }}>Apply FIFO allocation</Button>
    <Table<Candidate> size="small" rowKey="id" loading={proposal.isFetching} dataSource={proposal.data ?? []} columns={[
      { title: 'Invoice', dataIndex: 'docNo' }, { title: 'Due date', render: (_, row) => formatDate(row.dueDate) },
      { title: 'Open', render: (_, row) => formatPKR(row.open) },
      { title: 'Allocation (PKR)', render: (_, row) => <Input aria-label={`Allocate to ${row.docNo}`} inputMode="decimal"
        value={allocated[row.id] ?? ''} onChange={(e) => setAllocated({ ...allocated, [row.id]: e.target.value })} /> },
    ]} />
    {used > gross ? <Alert type="error" message="Allocations exceed the receipt total." /> : <Typography.Paragraph>Customer advance {formatPKR(amountText(gross - used))}</Typography.Paragraph>}
    <Button htmlType="submit" type="primary" loading={busy} disabled={!customer || !date || !bank || !reference.trim() || paisa(amount) <= 0n || used > gross}>Create receipt draft</Button>
  </Form>;
}

function DocumentDetails({ data }: { data: Detail }) {
  return <>
    {data.origin === 'OPENING' && <Typography.Paragraph>Opening balance · Legacy invoice {data.legacyInvoiceNo} · Original {formatPKR(data.legacyOriginalPkr)}</Typography.Paragraph>}
    <Typography.Paragraph>{data.customerName} · {formatDate(data.docDate)} · {formatPKR(data.total)} · <StatusTag status={data.status} /></Typography.Paragraph>
    {data.dueDate && <Typography.Paragraph>Due {formatDate(data.dueDate)}{data.open !== null && ` · Open ${formatPKR(data.open)}`}</Typography.Paragraph>}
    {data.reason && <Typography.Paragraph>{data.reason}</Typography.Paragraph>}
    {data.bankReference && <Typography.Paragraph>Bank reference {data.bankReference} · Received {formatPKR(data.receivedAmount)} · WHT {formatPKR(data.whtAmount)} · Advance {formatPKR(data.advance)}</Typography.Paragraph>}
    {data.invoiceLines.length > 0 && <Table<InvoiceLine> size="small" rowKey="id" pagination={false} dataSource={data.invoiceLines} columns={[
      { title: 'Product', dataIndex: 'product' }, { title: 'Lots', render: (_, line) => line.batches.map((batch) => batch.lotNo).join(', ') },
      { title: 'Quantity', dataIndex: 'qty' }, { title: 'Net', render: (_, line) => formatPKR(line.net) }, { title: 'Tax', render: (_, line) => formatPKR(line.tax) },
    ]} />}
    {data.creditLines.length > 0 && <Table<Detail['creditLines'][number]> size="small" rowKey="id" pagination={false} dataSource={data.creditLines} columns={[
      { title: 'Returned quantity', dataIndex: 'qty' }, { title: 'Net credit', render: (_, line) => formatPKR(line.net) },
      { title: 'Tax credit', render: (_, line) => formatPKR(line.tax) },
    ]} />}
    {data.allocations.length > 0 && <Table<Detail['allocations'][number]> size="small" rowKey="id" dataSource={data.allocations}
      columns={[{ title: 'Invoice', render: (_, row) => <AllocationInvoice id={row.invoiceId} /> }, { title: 'Allocation', render: (_, row) => formatPKR(row.amount) }]} />}
    {['POSTED', 'REVERSED'].includes(data.status) && <FinancialImpact sourceType={data.origin === 'OPENING' ? 'OPENING_AR' : data.kind} sourceId={data.id} />}
  </>;
}

function AllocationInvoice({ id }: { id: string }) {
  const invoice = useQuery({ queryKey: ['ar', 'sales-invoices', id], queryFn: () => api<Detail>(`/fin/sales-invoices/${id}`) });
  return <>{invoice.data?.docNo ?? `#${id}`}</>;
}

export function ArDocumentsPage({ resource }: { resource: Resource }) {
  const config = resources[resource];
  const path = `/fin/${resource}`;
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [active, setActive] = useDocumentId();
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<'post' | 'submit' | 'cancel' | 'reverse'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [search, setSearch] = useState('');
  const rows = useQuery({ queryKey: ['ar', resource, 'list', search],
    queryFn: () => api<Document[]>(`${path}?search=${encodeURIComponent(search)}`) });
  const detail = useQuery({ queryKey: ['ar', resource, active], enabled: !!active, queryFn: () => api<Detail>(`${path}/${active}`),
    refetchInterval: ({ state }) => state.data?.fbr?.nextAttemptAt ? 10_000 : false });
  const row = detail.data;
  const save = async (body: CreateArInvoice | CreateArCredit | CreateArReceipt) => {
    setBusy(true);
    setError(undefined);
    try {
      const saved = await api<Document>(path, { method: 'POST', body });
      setCreating(false);
      setActive(saved.id);
      await qc.invalidateQueries({ queryKey: ['ar'] });
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const saveValidated = async (prepare: () => CreateArInvoice | CreateArCredit | CreateArReceipt) => {
    try { await save(prepare()); } catch (err) { setError(errorText(err)); }
  };
  const action = async (verb: string, body?: object) => {
    if (!row) return;
    await api(`${path}/${row.id}/${verb}`, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
    setConfirm(undefined);
    await Promise.all([qc.invalidateQueries({ queryKey: ['ar'] }), qc.invalidateQueries({ queryKey: ['approvals'] })]);
  };
  const post = resource === 'credit-notes' ? 'submit' : 'post';
  return <Space direction="vertical" style={{ width: '100%' }}>
    <PageHeader title={config.title} />
    <Space wrap>
      {can(config.manage) && <Button type="primary" onClick={() => { setError(undefined); setCreating(true); }}>Create draft</Button>}
      <Input aria-label="Find by number or customer" placeholder="Find by number or customer" maxLength={80} allowClear value={search} onChange={(e) => setSearch(e.target.value)} />
    </Space>
    {rows.isError && <Alert type="error" message={errorText(rows.error)} />}
    <Table<Document> rowKey="id" loading={rows.isFetching} dataSource={rows.data} columns={[
      { title: 'Number', render: (_, entry) => <Button type="link" onClick={() => setActive(entry.id)}>{entry.docNo}</Button> },
      { title: 'Customer', dataIndex: 'customerName' }, { title: 'Date', render: (_, entry) => formatDate(entry.docDate) },
      { title: 'Total', render: (_, entry) => formatPKR(entry.total) },
      { title: 'Status', render: (_, entry) => <StatusTag status={entry.status} /> },
    ]} />
    <Modal open={creating} title={`New ${config.title.toLowerCase().slice(0, -1)}`} width={850} footer={null} destroyOnClose onCancel={() => setCreating(false)}>
      {error && <Alert type="error" message={error} />}
      {resource === 'sales-invoices' && <InvoiceForm busy={busy} save={saveValidated} />}
      {resource === 'credit-notes' && <CreditForm busy={busy} save={saveValidated} />}
      {resource === 'customer-receipts' && <ReceiptForm busy={busy} save={saveValidated} />}
    </Modal>
    <Drawer open={!!active} width={800} title={row?.docNo ?? config.title} onClose={() => setActive(undefined)}>
      {detail.isError && <Alert type="error" message={errorText(detail.error)} />}
      {row && <>
        <DocumentDetails data={row} />
        {resource !== 'customer-receipts' && row.origin !== 'OPENING' && (row.status === 'POSTED' || row.status === 'REVERSED') && (
          <Space wrap style={{ marginBlock: 12 }}>
            <Typography.Text strong>FBR</Typography.Text>
            {row.fbr ? <>
              <StatusTag status={row.fbr.status} />
              {row.fbr.fbrInvoiceNo && <Typography.Text copyable>{row.fbr.fbrInvoiceNo}</Typography.Text>}
              {row.fbr.error && <Typography.Text type="danger">{row.fbr.error}</Typography.Text>}
              <Link to="/fin/fbr-submissions">Open submissions</Link>
            </> : <Typography.Text type="secondary">No submission recorded</Typography.Text>}
          </Space>
        )}
        <Space wrap>
          {row.status === 'DRAFT' && can(config.manage) && <>
            <Button type="primary" onClick={() => { setError(undefined); setConfirm(post); }}>{post === 'submit' ? 'Submit for approval' : 'Post'}</Button>
            <Button danger onClick={() => setConfirm('cancel')}>Cancel draft</Button>
          </>}
          {row.status === 'PENDING_APPROVAL' && can('core.approval.inbox') && <Link to="/approvals">Open approval inbox</Link>}
          {row.status === 'POSTED' && can(config.reverse) && <Button danger onClick={() => setConfirm('reverse')}>Reverse</Button>}
          {(row.fileName || row.pdfVersions.length > 0) && (
            <Button onClick={async () => {
              try {
                const blob = await apiBlob(`${path}/${row.id}/pdf`);
                const latest = await detail.refetch();
                saveBlob(blob, latest.data?.pdfVersions[0]?.fileName ?? row.fileName ?? `${row.docNo}.pdf`);
              } catch (err) { void message.error(errorText(err)); }
            }}>Download current PDF</Button>
          )}
          {resource === 'credit-notes' && !row.pdfVersions.length && (row.status === 'POSTED' || row.status === 'REVERSED') &&
            (can('fin.invoice.manage') || can('fin.fbr.retry')) && (
              <Button loading={busy} onClick={async () => {
                setBusy(true);
                try {
                  await api(`${path}/${row.id}/pdf`, { method: 'POST' });
                  await detail.refetch();
                } catch (err) { void message.error(errorText(err)); }
                finally { setBusy(false); }
              }}>Issue credit note PDF</Button>
            )}
          {row.pdfVersions.filter((version) => version.status === 'SUPERSEDED').map((version) => (
            <Button key={version.id} onClick={async () => {
              try { saveBlob(await apiBlob(`${path}/${row.id}/pdf?versionId=${version.id}`), version.fileName); }
              catch (err) { void message.error(errorText(err)); }
            }}>Download PDF v{version.version} (superseded)</Button>
          ))}
        </Space>
      </>}
    </Drawer>
    <Modal open={confirm === 'post' || confirm === 'submit'} title={confirm === 'post' ? 'Post document' : 'Submit for approval'} confirmLoading={busy}
      onCancel={() => setConfirm(undefined)} onOk={async () => {
        setBusy(true);
        try { await action(post); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
      }}>{error ? <Alert type="error" message={error} /> : `Confirm ${row?.docNo ?? ''} for ${formatPKR(row?.total)}.`}</Modal>
    <ReasonModal open={confirm === 'cancel'} title="Cancel draft" reasonRequired onCancel={() => setConfirm(undefined)} onSubmit={(reason) => action('cancel', { reason })} />
    <ESignModal open={confirm === 'reverse'} title={`Reverse ${row?.docNo ?? ''}`} meaning="REVERSED" onCancel={() => setConfirm(undefined)}
      onSubmit={({ signature }) => action('reverse', { signature })} />
  </Space>;
}
