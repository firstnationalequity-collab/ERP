// Requisition budgets (PRC-04; 0106): one amount per requesting department, GL account and fiscal period, kept by the
// Finance Manager (fin.budget.manage). Committed = the estimated value of the department's requisitions in force
// (pending approval, approved, converted) in the period. A requisition over its budget takes a Finance approval step.
import { useState } from 'react';
import { App, Button, Select, Space, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CreateBudgetRequest,
  RequestingDepartment,
  UpdateBudgetRequest,
  type BudgetDto,
  type FiscalPeriodDto,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DocForm } from '../../components/DocForm';
import { PageHeader } from '../../components/PageHeader';
import { formatDateTime, formatDecimal } from '../../lib/format';

const departmentOptions = RequestingDepartment.map((value) => ({ value, label: value }));

export function BudgetsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [periodId, setPeriodId] = useState<string | undefined>();
  const [department, setDepartment] = useState<string | undefined>();
  const [editing, setEditing] = useState<BudgetDto | 'new' | null>(null);
  const periods = useQuery({ queryKey: ['fiscal-periods'], queryFn: () => api<FiscalPeriodDto[]>('/core/fiscal-periods') });
  const params = new URLSearchParams();
  if (periodId) params.set('fiscalPeriodId', periodId);
  if (department) params.set('department', department);
  const list = useQuery({ queryKey: ['fin', 'budgets', periodId, department], queryFn: () => api<BudgetDto[]>(`/fin/budgets?${params.toString()}`) });
  const manage = can('fin.budget.manage');
  const openPeriods = (periods.data ?? []).filter((p) => p.status === 'OPEN').map((p) => ({ value: p.id, label: p.name }));
  const saved = async () => {
    void message.success('Budget saved');
    setEditing(null);
    await qc.invalidateQueries({ queryKey: ['fin', 'budgets'] });
  };
  return (
    <>
      <PageHeader title="Requisition budgets" extra={manage && <Button type="primary" onClick={() => setEditing('new')}>Set budget</Button>}>
        One amount per department, account and fiscal period. A requisition is valued at its estimated unit costs; when it
        would take the department past the budget, it needs a Finance Manager approval after the department approval.
        Accounts without a budget are not checked.
      </PageHeader>
      <Space style={{ marginBottom: 12 }} wrap>
        <Select allowClear placeholder="Fiscal period" style={{ width: 200 }} value={periodId} onChange={setPeriodId}
          options={(periods.data ?? []).map((p) => ({ value: p.id, label: p.name }))} />
        <Select allowClear placeholder="Department" style={{ width: 200 }} value={department} onChange={setDepartment} options={departmentOptions} />
      </Space>
      <Table<BudgetDto>
        rowKey="id"
        loading={list.isLoading}
        dataSource={list.data ?? []}
        pagination={{ pageSize: 50 }}
        locale={{ emptyText: list.error ? errorText(list.error) : 'No budgets yet' }}
        columns={[
          { title: 'Period', render: (_, r) => <>{r.periodName} {r.periodStatus !== 'OPEN' && <Tag>{r.periodStatus}</Tag>}</> },
          { title: 'Department', dataIndex: 'department' },
          { title: 'Account', render: (_, r) => `${r.accountCode} — ${r.accountName}` },
          { title: 'Budget (PKR)', align: 'right', render: (_, r) => formatDecimal(r.amount, 2) },
          { title: 'Committed', align: 'right', render: (_, r) => formatDecimal(r.committed, 2) },
          { title: 'Remaining', align: 'right', render: (_, r) => (
            r.remaining.startsWith('-') ? <Tag color="red">{formatDecimal(r.remaining, 2)}</Tag> : formatDecimal(r.remaining, 2)
          ) },
          { title: 'Notes', dataIndex: 'notes' },
          { title: 'Last changed', render: (_, r) => `${r.updatedBy}, ${formatDateTime(r.updatedAt)}` },
          { title: '', render: (_, r) => manage && r.periodStatus === 'OPEN' && <Button type="link" onClick={() => setEditing(r)}>Change</Button> },
        ]}
      />
      {editing === 'new' && (
        <DocForm
          open
          title="Set requisition budget"
          mode="create"
          schema={CreateBudgetRequest}
          initialValues={{ fiscalPeriodId: periodId ?? '', department: department ?? '', accountId: '', amount: '', notes: '' }}
          fields={[
            { name: 'fiscalPeriodId', label: 'Fiscal period (open)', kind: 'select', options: openPeriods },
            { name: 'department', label: 'Department', kind: 'select', options: departmentOptions },
            { name: 'accountId', label: 'Account (an item category\'s inventory account)', kind: 'ref', path: '/fin/accounts', params: { active: 'active' } },
            { name: 'amount', label: 'Budget (PKR)', kind: 'decimal' },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api('/fin/budgets', { method: 'POST', body: values });
            await saved();
          }}
        />
      )}
      {editing && editing !== 'new' && (
        <DocForm
          open
          title={`Change ${editing.department} budget, ${editing.accountCode}, ${editing.periodName}`}
          mode="edit"
          schema={UpdateBudgetRequest}
          initialValues={{ amount: editing.amount, notes: editing.notes ?? '' }}
          fields={[
            { name: 'amount', label: 'Budget (PKR)', kind: 'decimal' },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api(`/fin/budgets/${editing.id}`, { method: 'PATCH', body: values });
            await saved();
          }}
        />
      )}
    </>
  );
}
