// "Extra issuances" report (core enhancement 2; 0075): every material issued to a batch beyond its lot plan, with the
// reason, who authorised it (Production Manager) and the dispensing checker. Values only for fin.costing.view.
import { useState } from 'react';
import { Alert, DatePicker, Space, Table, Tag } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { ExtraIssueReportRow } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { PageHeader } from '../../components/PageHeader';
import { formatDate, formatDecimal, formatPKR } from '../../lib/format';
import { buildQuery } from '../../lib/query';

export function ExtraIssuesPage() {
  const [date, setDate] = useState<{ from?: string; to?: string }>({});
  const query = buildQuery(date);
  const rows = useQuery({ queryKey: ['prod', 'extra-issues', query], queryFn: () => api<ExtraIssueReportRow[]>(`/prod/extra-issues${query}`) });
  const showValue = (rows.data ?? []).some((r) => r.value !== null);
  return (
    <>
      <PageHeader title="Extra issuances">
        Material issued to a batch beyond its lot plan, authorised by the Production Manager. It is part of the batch&apos;s
        material cost and is listed separately on the BMR and the batch cost report.
      </PageHeader>
      <Space style={{ marginBottom: 12 }}>
        <DatePicker.RangePicker aria-label="Issue date" format="DD-MM-YYYY"
          onChange={(value) => setDate({ from: value?.[0]?.format('YYYY-MM-DD'), to: value?.[1]?.format('YYYY-MM-DD') })} />
      </Space>
      {rows.isError && <Alert showIcon type="error" message={errorText(rows.error)} />}
      <Table<ExtraIssueReportRow>
        rowKey="issueId"
        size="small"
        loading={rows.isLoading}
        dataSource={rows.data ?? []}
        locale={{ emptyText: 'No extra issues in this period' }}
        columns={[
          { title: 'Date', render: (_, r) => formatDate(r.issuedOn) },
          { title: 'Batch', render: (_, r) => <>{r.batchNo}<br />{r.productName}</> },
          { title: 'Material', render: (_, r) => `${r.materialLineNo}. ${r.itemCode} — ${r.itemName}` },
          { title: 'Lot', dataIndex: 'lotNo' },
          { title: 'Qty', align: 'right', render: (_, r) => `${formatDecimal(r.qty, 4)} ${r.uomCode}` },
          ...(showValue ? [{ title: 'Value', align: 'right' as const, render: (_: unknown, r: ExtraIssueReportRow) => formatPKR(r.value) }] : []),
          { title: 'Reason', dataIndex: 'reason' },
          { title: 'Deviation', render: (_, r) => r.deviationDocNo ?? '' },
          { title: 'Issued by', render: (_, r) => r.issuedByName ?? '' },
          { title: 'Authorised by', render: (_, r) => r.authorizedByName ?? '' },
          {
            title: 'Checked',
            render: (_, r) => (r.status === 'VERIFIED' ? <Tag color="green">{r.verifiedByName}</Tag> : <Tag color="orange">Waiting for a checker</Tag>),
          },
        ]}
      />
    </>
  );
}
