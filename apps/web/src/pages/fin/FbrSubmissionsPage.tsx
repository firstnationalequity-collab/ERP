import { useState } from 'react';
import { Alert, App, Button, DatePicker, Input, Select, Space, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { FbrStatus, type FbrConnector, type FbrMode, type FbrQueueRow, type Page } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { ESignModal } from '../../components/ESignModal';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDateTime } from '../../lib/format';
import { buildQuery } from '../../lib/query';

type Queue = Page<FbrQueueRow> & { mode: FbrMode; connector: FbrConnector | null };

export function FbrSubmissionsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [params] = useSearchParams();
  const [status, setStatus] = useState<FbrStatus | undefined>(() => FbrStatus.find((key) => key === params.get('status')));
  const [date, setDate] = useState<{ from?: string; to?: string }>({});
  const [retrying, setRetrying] = useState<string>();
  // Review of PR #7 (0072): an outcome PRAL never confirmed is reconciled after checking PRAL (e-signed).
  const [reconciling, setReconciling] = useState<{ row: FbrQueueRow; outcome: 'ACCEPTED' | 'NOT_RECEIVED' }>();
  const [fbrNo, setFbrNo] = useState('');
  const query = buildQuery({ ...date, status, page });
  const rows = useQuery({
    queryKey: ['fbr-submissions', query],
    queryFn: () => api<Queue>(`/fin/fbr-submissions${query}`),
    refetchInterval: 15_000,
  });
  const active = rows.data;
  async function retry(row: FbrQueueRow) {
    setRetrying(row.id);
    try {
      await api(`/fin/fbr-submissions/${row.id}/retry`, { method: 'POST' });
      await Promise.all([qc.invalidateQueries({ queryKey: ['fbr-submissions'] }), qc.invalidateQueries({ queryKey: ['ar'] })]);
    } catch (error) {
      void message.error(errorText(error));
    } finally {
      setRetrying(undefined);
    }
  }
  return <>
    <PageHeader title="FBR submissions" extra={active && <Tag>Mode {active.mode.toUpperCase()}{active.connector && ` · ${active.connector}`}</Tag>} />
    <Space wrap style={{ marginBottom: 16 }}>
      <Select aria-label="Status" placeholder="All statuses" allowClear value={status} style={{ width: 160 }}
        options={FbrStatus.map((value) => ({ value, label: value }))}
        onChange={(value) => { setStatus(value); setPage(1); }} />
      <DatePicker.RangePicker aria-label="Document date" format="DD-MM-YYYY"
        onChange={(value) => { setDate({ from: value?.[0]?.format('YYYY-MM-DD'), to: value?.[1]?.format('YYYY-MM-DD') }); setPage(1); }} />
    </Space>
    {rows.isError && <Alert showIcon type="error" message={errorText(rows.error)} />}
    <Table<FbrQueueRow> rowKey="id" loading={rows.isFetching} dataSource={active?.items ?? []} scroll={{ x: 'max-content' }}
      pagination={{ current: page, pageSize: active?.pageSize ?? 25, total: active?.total, showSizeChanger: false, onChange: setPage }}
      columns={[
        { title: 'Document', render: (_, row) => <Link to={`/fin/${row.kind === 'CREDIT_NOTE' ? 'credit-notes' : 'sales-invoices'}?id=${row.documentId}`}>{row.docNo}</Link> },
        { title: 'Date', render: (_, row) => formatDate(row.docDate) },
        { title: 'Mode', render: (_, row) => `${row.mode} / ${row.connector}` },
        { title: 'Status', render: (_, row) => <StatusTag status={row.status} /> },
        { title: 'FBR invoice no.', dataIndex: 'fbrInvoiceNo' },
        { title: 'Attempts', dataIndex: 'attempts' },
        { title: 'Next attempt', render: (_, row) => formatDateTime(row.nextAttemptAt) },
        { title: 'Failure reason', dataIndex: 'error', width: 360 },
        ...(can('fin.fbr.retry') ? [{ title: 'Action', render: (_: unknown, row: FbrQueueRow) => row.status === 'FAILED' && (row.needsReconciliation
          ? <Space>
              <Button onClick={() => { setFbrNo(''); setReconciling({ row, outcome: 'ACCEPTED' }); }}>PRAL has it</Button>
              <Button disabled={active?.mode !== row.mode || active?.connector !== row.connector}
                onClick={() => setReconciling({ row, outcome: 'NOT_RECEIVED' })}>Not in PRAL: resend</Button>
            </Space>
          : <Button loading={retrying === row.id} disabled={active?.mode !== row.mode || active?.connector !== row.connector}
              onClick={() => void retry(row)}>Retry</Button>
        ) }] : []),
      ]} />
    {reconciling && <ESignModal open meaning="REVIEWED" title={`Reconcile ${reconciling.row.docNo} with PRAL`}
      summary={reconciling.outcome === 'ACCEPTED'
        ? 'PRAL holds this document: record its FBR invoice number. Nothing is sent again.'
        : 'PRAL has no record of this document: send it once more.'}
      onCancel={() => setReconciling(undefined)} onSubmit={async ({ signature }) => {
        await api(`/fin/fbr-submissions/${reconciling.row.id}/reconcile`, { method: 'POST', idempotencyKey: newIdempotencyKey(),
          body: reconciling.outcome === 'ACCEPTED' ? { outcome: 'ACCEPTED', fbrInvoiceNo: fbrNo.trim(), signature } : { outcome: 'NOT_RECEIVED', signature } });
        setReconciling(undefined);
        await Promise.all([qc.invalidateQueries({ queryKey: ['fbr-submissions'] }), qc.invalidateQueries({ queryKey: ['ar'] })]);
      }}>
      {reconciling.outcome === 'ACCEPTED' && <Input aria-label="FBR invoice number" placeholder="FBR invoice number from PRAL" value={fbrNo} onChange={(e) => setFbrNo(e.target.value)} />}
    </ESignModal>}
  </>;
}
