import { useState } from 'react';
import { Alert, Button, Space, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BatchReleaseCheckLabels, type BatchReleaseChecks, type BatchReleaseDto, type QaLotDto } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { StatusTag } from '../../components/StatusTag';

interface Pending {
  resource: 'batches' | 'return-lots';
  id: string;
  label: string;
  action: 'release' | 'reject';
}

export function BatchReleasePage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [pending, setPending] = useState<Pending | null>(null);
  const queue = useQuery({ queryKey: ['qa', 'batches'], queryFn: () => api<BatchReleaseDto[]>('/qa/batches') });
  const returns = useQuery({ queryKey: ['qa', 'return-lots'], queryFn: () => api<QaLotDto[]>('/qa/return-lots') });
  const actions = (r: Omit<Pending, 'action'>, releaseReady: boolean, rejectReady: boolean) => (
    <Space wrap>
      {can('qa.batch.release') && <Button type="primary" disabled={!releaseReady} onClick={() => setPending({ ...r, action: 'release' })}>Release</Button>}
      {can('qa.lot.reject_fg') && <Button danger disabled={!rejectReady} onClick={() => setPending({ ...r, action: 'reject' })}>Reject</Button>}
    </Space>
  );
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <PageHeader title="Batch release queue" />
      {queue.isError && <Alert type="error" showIcon message={errorText(queue.error)} />}
      <Table<BatchReleaseDto> rowKey="orderId" loading={queue.isLoading} dataSource={queue.data ?? []} columns={[
        { title: 'Batch', dataIndex: 'batchNo' },
        { title: 'FG lot', dataIndex: 'lotNo' },
        { title: 'Lot status', render: (_, row) => row.lotStatus && <StatusTag status={row.lotStatus} /> },
        { title: 'Release checklist', render: (_, row) => <Space wrap>
          {(Object.keys(BatchReleaseCheckLabels) as (keyof BatchReleaseChecks)[]).map((key) => (
            <Tag key={key} color={row.checks[key] ? 'green' : 'orange'}>
              {BatchReleaseCheckLabels[key]} · {row.checks[key] ? 'Met' : 'Pending'}
            </Tag>
          ))}
        </Space> },
        { title: 'Decision', render: (_, row) => actions(
          { resource: 'batches', id: row.orderId, label: row.batchNo },
          Object.values(row.checks).every(Boolean),
          (row.lotStatus === 'HOLD' || row.lotStatus === 'UNDER_TEST') && row.checks.noOpenOos,
        ) },
      ]} />
      <PageHeader title="Return lots on hold" />
      {returns.isError && <Alert type="error" showIcon message={errorText(returns.error)} />}
      <Table<QaLotDto> rowKey="lotId" loading={returns.isLoading} dataSource={returns.data ?? []} columns={[
        { title: 'Lot', dataIndex: 'lotNo' },
        { title: 'Item', dataIndex: 'itemName' },
        { title: 'On hand', dataIndex: 'onHand' },
        { title: 'Decision', render: (_, row) => actions({ resource: 'return-lots', id: row.lotId, label: row.lotNo }, true, true) },
      ]} />
      <ESignModal open={pending !== null} title={pending ? `${pending.action === 'release' ? 'Release' : 'Reject'} ${pending.label}` : 'QA decision'}
        meaning={pending?.action === 'reject' ? 'REJECTED' : 'RELEASED'}
        summary={pending?.resource === 'return-lots' && pending.action === 'release' ? 'Enter the return assessment in the reason field and sign.' : undefined}
        onCancel={() => setPending(null)} onSubmit={async ({ signature }) => {
          if (!pending) return;
          await api(`/qa/${pending.resource}/${pending.id}/${pending.action}`, {
            method: 'POST', body: { signature }, idempotencyKey: newIdempotencyKey(),
          });
          setPending(null);
          await qc.invalidateQueries({ queryKey: ['qa'] });
          await qc.invalidateQueries({ queryKey: ['prod', 'orders'] });
        }} />
    </Space>
  );
}
