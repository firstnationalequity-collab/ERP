// Planning / MRP (PLN-01, 03, 04; 0107). Forecasts per product per month; read-only plans: FG demand (confirmed sales
// orders + forecast) netted into planned batches, materials netted against approved, quarantine, open PO / PR and
// customer stock with a needed-by date. From a plan the Planner creates one DRAFT requisition and the PLANNED batches;
// nothing posts until those documents follow their normal flows.
import { useState } from 'react';
import { Alert, App, Button, Card, InputNumber, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  RequestingDepartment,
  SetForecastRequest,
  type ForecastDto,
  type PlanDto,
  type PlanMaterialDto,
  type PlanProductDto,
  type PlanSummaryDto,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DocForm } from '../../components/DocForm';
import { PageHeader } from '../../components/PageHeader';
import { companyToday, formatDate, formatDateTime, formatDecimal } from '../../lib/format';

const qty = (v: string | null) => formatDecimal(v, 4);
const monthLabel = (m: string) => `${m.slice(5, 7)}-${m.slice(0, 4)}`;

function PlanDetail({ id, manage }: { id: string; manage: boolean }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [department, setDepartment] = useState<string>('Production');
  const plan = useQuery({ queryKey: ['prod', 'plans', id], queryFn: () => api<PlanDto>(`/prod/plans/${id}`) });
  const refresh = async () => { await qc.invalidateQueries({ queryKey: ['prod', 'plans'] }); };
  const requisition = useMutation({
    mutationFn: () => api<PlanDto>(`/prod/plans/${id}/requisition`, { method: 'POST', body: { department } }),
    onSuccess: async (p) => { void message.success(`Requisition ${p.prDocNo ?? ''} created as DRAFT`); await refresh(); },
    onError: (e) => void message.error(errorText(e)),
  });
  const orders = useMutation({
    mutationFn: () => api<PlanDto>(`/prod/plans/${id}/production-orders`, { method: 'POST' }),
    onSuccess: async () => { void message.success('Planned batches created'); await refresh(); },
    onError: (e) => void message.error(errorText(e)),
  });
  if (plan.isError) return <Alert showIcon type="error" message={errorText(plan.error)} />;
  const p = plan.data;
  if (!p) return null;
  const ownShort = p.materials.some((m) => m.supplierCustomerId === null && !/^0(\.0+)?$/.test(m.shortfallQty));
  const batchesToMake = p.productLines.some((l) => l.plannedBatches > l.orders.length);
  return (
    <Card size="small" title={`${p.docNo} — ${formatDate(p.horizonFrom)} to ${formatDate(p.horizonTo)}`}
      extra={<span>Made {formatDateTime(p.createdAt)} by {p.createdBy}; lead time {p.leadDays} days</span>}>
      {manage && (
        <Space wrap style={{ marginBottom: 12 }}>
          <Select aria-label="Requesting department" style={{ width: 180 }} value={department} onChange={setDepartment}
            options={RequestingDepartment.map((d) => ({ value: d, label: d }))} />
          <Button disabled={!!p.prId || !ownShort} loading={requisition.isPending} onClick={() => requisition.mutate()}>
            {p.prId ? `Requisition ${p.prDocNo ?? ''} created` : 'Create draft requisition'}
          </Button>
          <Button disabled={!batchesToMake} loading={orders.isPending} onClick={() => orders.mutate()}>Create planned batches</Button>
          {p.planDate !== companyToday() && <Tag>Older plan: generate a new one to act on it</Tag>}
        </Space>
      )}
      <Typography.Title level={5}>Finished goods</Typography.Title>
      <Table<PlanProductDto>
        rowKey="id" size="small" pagination={false} dataSource={p.productLines} scroll={{ x: true }}
        columns={[
          { title: 'Product', render: (_, r) => <>{r.productCode} — {r.productName}{r.customerName && <><br /><Tag>Toll: {r.customerName}</Tag></>}</> },
          { title: 'Orders', align: 'right', render: (_, r) => qty(r.orderDemand) },
          { title: 'Forecast', align: 'right', render: (_, r) => qty(r.forecastDemand) },
          { title: 'Demand', align: 'right', render: (_, r) => qty(r.demand) },
          { title: 'Released', align: 'right', render: (_, r) => qty(r.releasedStock) },
          { title: 'In QC', align: 'right', render: (_, r) => qty(r.pendingStock) },
          { title: 'Open batches', align: 'right', render: (_, r) => qty(r.openBatches) },
          { title: 'Net', align: 'right', render: (_, r) => `${qty(r.netRequirement)} ${r.uomCode}` },
          { title: 'Batches', align: 'right', render: (_, r) => (r.batchOutput ? `${r.plannedBatches} × ${qty(r.batchOutput)}` : r.plannedBatches) },
          { title: 'Needed by', render: (_, r) => formatDate(r.neededBy) },
          { title: 'Start', render: (_, r) => formatDate(r.plannedDate) },
          { title: 'Batches made', render: (_, r) => r.orders.map((o) => <Tag key={o.id}>{o.batchNo} {o.status}</Tag>) },
          { title: 'Note', render: (_, r) => r.problem && <Tag color="orange">{r.problem}</Tag> },
        ]}
      />
      <Typography.Title level={5} style={{ marginTop: 16 }}>Materials</Typography.Title>
      <Table<PlanMaterialDto>
        rowKey="id" size="small" pagination={false} dataSource={p.materials} scroll={{ x: true }}
        columns={[
          { title: 'Material', render: (_, r) => <>{r.itemCode} — {r.itemName} <Tag>{r.itemType}</Tag></> },
          { title: 'Supplied by', render: (_, r) => (r.supplierCustomerName ? <Tag color="purple">{r.supplierCustomerName}</Tag> : 'Albert') },
          { title: 'Need', align: 'right', render: (_, r) => `${qty(r.grossQty)} ${r.uomCode}` },
          { title: 'Approved', align: 'right', render: (_, r) => qty(r.approvedQty) },
          { title: 'Quarantine', align: 'right', render: (_, r) => qty(r.quarantineQty) },
          { title: 'Open PO', align: 'right', render: (_, r) => qty(r.openPoQty) },
          { title: 'Open PR', align: 'right', render: (_, r) => qty(r.openPrQty) },
          { title: 'Customer stock', align: 'right', render: (_, r) => qty(r.customerStockQty) },
          { title: 'Shortfall', align: 'right', render: (_, r) => (/^0(\.0+)?$/.test(r.shortfallQty) ? qty(r.shortfallQty) : <Tag color="red">{qty(r.shortfallQty)}</Tag>) },
          { title: 'Needed by', render: (_, r) => formatDate(r.neededBy) },
        ]}
      />
    </Card>
  );
}

function PlansTab({ manage }: { manage: boolean }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [months, setMonths] = useState<number>(3);
  const [selected, setSelected] = useState<string | null>(null);
  const plans = useQuery({ queryKey: ['prod', 'plans'], queryFn: () => api<PlanSummaryDto[]>('/prod/plans') });
  const generate = useMutation({
    mutationFn: () => api<PlanDto>('/prod/plans', { method: 'POST', body: { months } }),
    onSuccess: async (p) => { void message.success(`Plan ${p.docNo} generated`); setSelected(p.id); await qc.invalidateQueries({ queryKey: ['prod', 'plans'] }); },
    onError: (e) => void message.error(errorText(e)),
  });
  const shown = selected ?? plans.data?.[0]?.id ?? null;
  return (
    <>
      {manage && (
        <Space style={{ marginBottom: 12 }} wrap>
          <span>Months ahead</span>
          <InputNumber aria-label="Months ahead" min={1} max={12} value={months} onChange={(v) => setMonths(v ?? 3)} />
          <Button type="primary" loading={generate.isPending} onClick={() => generate.mutate()}>Generate plan</Button>
        </Space>
      )}
      <Table<PlanSummaryDto>
        rowKey="id" size="small" loading={plans.isLoading} dataSource={plans.data ?? []} pagination={{ pageSize: 10 }}
        locale={{ emptyText: plans.error ? errorText(plans.error) : 'No plans yet' }}
        onRow={(r) => ({ onClick: () => setSelected(r.id), style: { cursor: 'pointer' } })}
        rowClassName={(r) => (r.id === shown ? 'ant-table-row-selected' : '')}
        columns={[
          { title: 'Plan', dataIndex: 'docNo' },
          { title: 'Date', render: (_, r) => formatDate(r.planDate) },
          { title: 'Horizon', render: (_, r) => `${formatDate(r.horizonFrom)} – ${formatDate(r.horizonTo)}` },
          { title: 'Products', dataIndex: 'products', align: 'right' },
          { title: 'Shortfalls', align: 'right', render: (_, r) => (r.shortfalls > 0 ? <Tag color="red">{r.shortfalls}</Tag> : 0) },
          { title: 'Requisition', render: (_, r) => r.prDocNo ?? '—' },
          { title: 'By', dataIndex: 'createdBy' },
        ]}
      />
      {shown && <PlanDetail id={shown} manage={manage} />}
    </>
  );
}

function ForecastsTab({ manage }: { manage: boolean }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Partial<ForecastDto> | null>(null);
  const list = useQuery({ queryKey: ['prod', 'forecasts'], queryFn: () => api<ForecastDto[]>('/prod/forecasts') });
  return (
    <>
      {manage && <Button type="primary" style={{ marginBottom: 12 }} onClick={() => setEditing({})}>Set forecast</Button>}
      <Table<ForecastDto>
        rowKey="id" size="small" loading={list.isLoading} dataSource={list.data ?? []} pagination={{ pageSize: 50 }}
        locale={{ emptyText: list.error ? errorText(list.error) : 'No forecasts from this month on' }}
        columns={[
          { title: 'Month', render: (_, r) => monthLabel(r.month) },
          { title: 'Product', render: (_, r) => `${r.productCode} — ${r.productName}` },
          { title: 'Forecast', align: 'right', render: (_, r) => `${qty(r.qty)} ${r.uomCode}` },
          { title: 'Notes', dataIndex: 'notes' },
          { title: 'Last changed', render: (_, r) => `${r.updatedBy}, ${formatDateTime(r.updatedAt)}` },
          { title: '', render: (_, r) => manage && <Button type="link" onClick={() => setEditing(r)}>Change</Button> },
        ]}
      />
      {editing && (
        <DocForm
          open
          title="Demand forecast"
          mode={editing.id ? 'edit' : 'create'}
          schema={SetForecastRequest}
          initialValues={{ productId: editing.productId ?? '', month: editing.month ?? '', qty: editing.qty ?? '', notes: editing.notes ?? '' }}
          fields={[
            { name: 'productId', label: 'Product', kind: 'ref', path: '/master/products', params: { active: 'active' } },
            { name: 'month', label: 'Month (first day, YYYY-MM-01)', kind: 'text' },
            { name: 'qty', label: "Quantity (product's base unit; 0 = none)", kind: 'decimal' },
            { name: 'notes', label: 'Notes', kind: 'textarea' },
          ]}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api('/prod/forecasts', { method: 'PUT', body: values });
            void message.success('Forecast saved');
            setEditing(null);
            await qc.invalidateQueries({ queryKey: ['prod', 'forecasts'] });
          }}
        />
      )}
    </>
  );
}

export function PlanningPage() {
  const { can } = useAuth();
  const manage = can('prod.plan.manage');
  return (
    <>
      <PageHeader title="Planning (MRP)">
        Demand is the open quantity of confirmed sales orders plus the forecast (per month the larger counts). A plan nets
        it against released FG, FG in QC and open batches, plans batches of the approved formula and nets their materials
        against approved and quarantine stock, open POs and requisitions; toll materials only against the customer&apos;s
        stock. A plan posts nothing: requisitions and batches made from it follow their normal approvals.
      </PageHeader>
      <Tabs items={[
        { key: 'plans', label: 'Plans', children: <PlansTab manage={manage} /> },
        { key: 'forecasts', label: 'Forecasts', children: <ForecastsTab manage={manage} /> },
      ]} />
    </>
  );
}
