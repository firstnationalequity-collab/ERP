import { Alert, Card, Empty, Pagination, Space, Spin, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { JournalEntryDetailDto, JournalLineDto, Page, PostingEvent } from '@albert/shared';
import { api, errorText } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { formatDate, formatDecimal } from '../lib/format';
import { RefLabel } from './RefSelect';

type Source = { sourceType: string; sourceId: string; events?: PostingEvent[]; movementId?: string };

export function FinancialImpact({ sourceType, sourceId, events, movementId }: Source) {
  const { can } = useAuth();
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ sourceType, sourceId, page: String(page) });
  if (events?.length) params.set('events', events.join(','));
  if (movementId) params.set('movementId', movementId);
  const query = useQuery({
    queryKey: ['fin', 'journals', 'impact', params.toString()],
    queryFn: () => api<Page<JournalEntryDetailDto>>(`/fin/journals/impact?${params}`),
    enabled: can('fin.view'),
  });
  if (!can('fin.view')) return null;
  return <Card title="Financial impact" size="small" style={{ marginTop: 16 }}>
    {query.isError ? <Alert type="error" showIcon message={errorText(query.error)} /> : query.isPending ? <Spin /> :
      query.data.total === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No journal entries for this document" /> :
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          {query.data.items.map((entry) => <section key={entry.id}>
            <Space wrap><Link to={`/fin/journals?id=${entry.id}`}>{entry.docNo}</Link>
              <Typography.Text>{formatDate(entry.entryDate)} · {entry.narration}</Typography.Text>
              {entry.reversalOf && <Typography.Text type="secondary">Reversal</Typography.Text>}
            </Space>
            <JournalAmounts lines={entry.lines} />
          </section>)}
          {query.data.total > query.data.pageSize && <Pagination current={page} pageSize={query.data.pageSize}
            total={query.data.total} onChange={setPage} showSizeChanger={false} />}
        </Space>}
  </Card>;
}

function JournalAmounts({ lines }: { lines: JournalLineDto[] }) {
  return <Table<JournalLineDto> rowKey="id" size="small" pagination={false} dataSource={lines} scroll={{ x: true }}
    columns={[
      { title: 'Account', render: (_, line) => `${line.accountCode} ${line.accountName}` },
      { title: 'Debit', align: 'right', render: (_, line) => formatDecimal(line.debit, 2) },
      { title: 'Credit', align: 'right', render: (_, line) => formatDecimal(line.credit, 2) },
      { title: 'Cost centre', render: (_, line) => <RefLabel path="/fin/cost-centers" id={line.costCenterId} /> },
    ]} />;
}
