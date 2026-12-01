// Cost rates per production line (M6 task 6; 0059): machine-hour rate, labour-hour rate and overhead % (of machine +
// labour), dated, kept by the Finance Manager (fin.cost_rate.manage). A batch is costed at the rates in force on its
// close date. A rate starts today or later; once in force it never changes — enter a new rate from a later date.
import { useState } from 'react';
import { App, Button, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CreateCostRateRequest, UpdateCostRateRequest, type CostRateDto } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DocForm } from '../../components/DocForm';
import { PageHeader } from '../../components/PageHeader';
import { companyToday, formatDate, formatDateTime, formatDecimal } from '../../lib/format';

const queryKey = ['fin', 'cost-rates'];
const rateFields = [
  { name: 'machineRate', label: 'Machine-hour rate (PKR)', kind: 'decimal' as const },
  { name: 'labourRate', label: 'Labour-hour rate (PKR)', kind: 'decimal' as const },
  { name: 'overheadPct', label: 'Overhead % (of machine + labour)', kind: 'decimal' as const },
  { name: 'notes', label: 'Notes', kind: 'textarea' as const },
];

export function CostRatesPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<CostRateDto | 'new' | null>(null);
  const list = useQuery({ queryKey, queryFn: () => api<CostRateDto[]>('/fin/cost-rates') });
  const manage = can('fin.cost_rate.manage');
  const saved = async () => {
    void message.success('Cost rate saved');
    setEditing(null);
    await qc.invalidateQueries({ queryKey });
  };
  return (
    <>
      <PageHeader title="Cost rates" extra={manage && <Button type="primary" onClick={() => setEditing('new')}>Enter rate</Button>}>
        Conversion cost at batch close = machine hours × machine rate + labour hours × labour rate, plus overhead % of the two, at the
        line&apos;s rates in force on the close date. A rate in force never changes; enter a new one from a later date.
      </PageHeader>
      <Table<CostRateDto>
        rowKey="id"
        loading={list.isLoading}
        dataSource={list.data ?? []}
        pagination={{ pageSize: 50 }}
        locale={{ emptyText: list.error ? errorText(list.error) : 'No rates yet' }}
        columns={[
          { title: 'Line', render: (_, r) => `${r.lineCode} — ${r.lineName}` },
          { title: 'From', render: (_, r) => formatDate(r.effectiveFrom) },
          { title: 'Machine / h', render: (_, r) => formatDecimal(r.machineRate, 2) },
          { title: 'Labour / h', render: (_, r) => formatDecimal(r.labourRate, 2) },
          { title: 'Overhead %', render: (_, r) => formatDecimal(r.overheadPct, 2) },
          { title: '', render: (_, r) => (r.inForce ? <Tag color="green">IN FORCE</Tag> : r.locked ? <Tag>REPLACED</Tag> : <Tag color="blue">FUTURE</Tag>) },
          { title: 'Last changed', render: (_, r) => `${r.updatedBy}, ${formatDateTime(r.updatedAt)}` },
          { title: '', render: (_, r) => manage && !r.locked && <Button type="link" onClick={() => setEditing(r)}>Correct</Button> },
        ]}
      />
      {editing === 'new' && (
        <DocForm
          open
          title="Enter cost rate"
          mode="create"
          schema={CreateCostRateRequest}
          initialValues={{ productionLineId: '', effectiveFrom: companyToday(), machineRate: '', labourRate: '', overheadPct: '', notes: '' }}
          fields={[
            { name: 'productionLineId', label: 'Production line', kind: 'ref', path: '/master/production-lines', params: { active: 'active' } },
            { name: 'effectiveFrom', label: 'In force from', kind: 'date' },
            ...rateFields,
          ]}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api('/fin/cost-rates', { method: 'POST', body: values });
            await saved();
          }}
        />
      )}
      {editing && editing !== 'new' && (
        <DocForm
          open
          title={`Correct ${editing.lineCode} rate from ${formatDate(editing.effectiveFrom)}`}
          mode="edit"
          schema={UpdateCostRateRequest}
          initialValues={{ machineRate: editing.machineRate, labourRate: editing.labourRate, overheadPct: editing.overheadPct, notes: editing.notes ?? '' }}
          fields={rateFields}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api(`/fin/cost-rates/${editing.id}`, { method: 'PATCH', body: values });
            await saved();
          }}
        />
      )}
    </>
  );
}
