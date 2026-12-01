// Production orders (M6 task 1; 0052): the Planner plans a batch of a product; it takes the product's APPROVED master
// formula and gets its batch number (AP26-0001). The drawer shows the materials and the material requirement: API
// quantities adjusted to each lot's assay (dried basis: assay × (100 − water) ÷ 100), the filler reduced by the API
// excess. Nothing is typed by the operator; nothing is held until the batch is released.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BatchStatus,
  CreateProductionOrderRequest,
  type MaterialRequirementDto,
  type ProductionOrderDto,
  type ProductionRequirementDto,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDecimal, toBusinessDate } from '../../lib/format';

const qKey = ['prod', 'orders'];

export function ProductionOrdersPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<ProductionOrderDto | 'new' | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: qKey });
  return (
    <>
      <PageHeader title="Production orders" extra={can('prod.order.manage') && <Button type="primary" onClick={() => setEditing('new')}>New batch</Button>}>
        A batch takes its product’s approved master formula. Open it to see the material requirement: API quantities adjusted to each
        lot’s assay, the filler reduced by the API excess.
      </PageHeader>
      <DataTable<ProductionOrderDto>
        title="Production orders"
        path="/prod/orders"
        queryKey={qKey}
        filters={[statusFilter(BatchStatus)]}
        searchPlaceholder="Search batch number"
        onRowClick={(r) => setOpenId(r.id)}
        columns={[
          { key: 'batchNo', title: 'Batch', render: (r) => r.batchNo, exportValue: (r) => r.batchNo },
          { key: 'product', title: 'Product', render: (r) => `${r.productCode} — ${r.productName}`, exportValue: (r) => `${r.productCode} — ${r.productName}` },
          { key: 'batchSize', title: 'Batch size', render: (r) => `${formatDecimal(r.batchSize)} ${r.batchUomCode}`, exportValue: (r) => r.batchSize, exportFormat: 'quantity' },
          { key: 'plannedDate', title: 'Planned', render: (r) => formatDate(r.plannedDate), exportValue: (r) => formatDate(r.plannedDate) },
          { key: 'customer', title: 'Toll customer', render: (r) => r.customerName ?? '—', exportValue: (r) => r.customerName ?? '' },
          { key: 'status', title: 'Status', render: (r) => <StatusTag status={r.status} /> },
        ]}
      />
      {editing && (
        <OrderEditor
          order={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async (id) => {
            await refresh();
            setOpenId(id);
          }}
        />
      )}
      {openId && <OrderDrawer id={openId} onClose={() => setOpenId(null)} onEdit={(o) => setEditing(o)} />}
    </>
  );
}

function OrderEditor({ order, onClose, onSaved }: { order: ProductionOrderDto | null; onClose(): void; onSaved(id: string): Promise<void> }) {
  const { message } = App.useApp();
  const [productId, setProductId] = useState<string | undefined>(order?.productId);
  const [batchSize, setBatchSize] = useState(order?.batchSize ?? '');
  const [plannedDate, setPlannedDate] = useState<string | null>(order?.plannedDate ?? null);
  const [notes, setNotes] = useState(order?.notes ?? '');
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const body = { productId, batchSize: batchSize.trim() || undefined, plannedDate, notes: notes.trim() || null };
    const parsed = CreateProductionOrderRequest.safeParse(body);
    if (!parsed.success) return setErrors(parsed.error.issues.map((i) => i.message));
    setBusy(true);
    try {
      const { productId: _p, ...update } = parsed.data;
      const saved = order
        ? await api<ProductionOrderDto>(`/prod/orders/${order.id}`, { method: 'PATCH', body: update })
        : await api<ProductionOrderDto>('/prod/orders', { method: 'POST', body: parsed.data });
      message.success(`Batch ${saved.batchNo} saved`);
      onClose();
      await onSaved(saved.id);
    } catch (err) {
      setErrors([errorText(err)]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={order ? `Change batch ${order.batchNo}` : 'New batch'} onCancel={onClose} onOk={save} okText="Save" confirmLoading={busy}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {errors.length > 0 && <Alert type="error" message={errors.map((e) => <div key={e}>{e}</div>)} />}
        <Typography.Text>Product</Typography.Text>
        <RefSelect path="/master/products" value={productId} onChange={(v) => setProductId(v ?? undefined)} disabled={!!order} aria-label="Product" />
        <Typography.Text>Batch size (in the formula’s batch unit; empty = the formula’s)</Typography.Text>
        <Input value={batchSize} onChange={(e) => setBatchSize(e.target.value)} aria-label="Batch size" />
        <Typography.Text>Planned date</Typography.Text>
        <DatePicker
          format="DD-MM-YYYY"
          value={plannedDate ? dayjs(plannedDate) : null}
          onChange={(d) => setPlannedDate(d ? toBusinessDate(d) : null)}
          aria-label="Planned date"
        />
        <Typography.Text>Notes</Typography.Text>
        <Input.TextArea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} aria-label="Notes" />
      </Space>
    </Modal>
  );
}

function OrderDrawer({ id, onClose, onEdit }: { id: string; onClose(): void; onEdit(o: ProductionOrderDto): void }) {
  const { can } = useAuth();
  const order = useQuery({ queryKey: [...qKey, id], queryFn: () => api<ProductionOrderDto>(`/prod/orders/${id}`) });
  const requirement = useQuery({
    queryKey: [...qKey, id, 'requirement'],
    queryFn: () => api<ProductionRequirementDto>(`/prod/orders/${id}/requirement`),
    enabled: order.data?.status === 'PLANNED',
  });
  const o = order.data;
  return (
    <Drawer open width={1000} onClose={onClose} title={o ? `Batch ${o.batchNo}` : 'Batch'}
      extra={o?.status === 'PLANNED' && can('prod.order.manage') && <Button onClick={() => onEdit(o)}>Change</Button>}>
      {order.error && <Alert type="error" message={errorText(order.error)} />}
      {o && (
        <Space direction="vertical" style={{ width: '100%' }} size="large">
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Product">{`${o.productCode} — ${o.productName}`}</Descriptions.Item>
            <Descriptions.Item label="Status"><StatusTag status={o.status} /></Descriptions.Item>
            <Descriptions.Item label="Batch size">{`${formatDecimal(o.batchSize)} ${o.batchUomCode}`}</Descriptions.Item>
            <Descriptions.Item label="Master formula">{`Version ${o.formulaVersion}`}</Descriptions.Item>
            <Descriptions.Item label="Planned date">{formatDate(o.plannedDate)}</Descriptions.Item>
            <Descriptions.Item label="Toll customer">{o.customerName ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="Planned by">{o.createdByName ?? o.createdBy}</Descriptions.Item>
            <Descriptions.Item label="Notes">{o.notes ?? '—'}</Descriptions.Item>
          </Descriptions>
          <Typography.Title level={5}>Material requirement</Typography.Title>
          {o.status === 'PLANNED' && (
            <Alert type="info" showIcon message="A plan over today’s free approved stock (earliest expiry first). Nothing is held until the batch is released." />
          )}
          {requirement.error && <Alert type="error" message={errorText(requirement.error)} />}
          <Table<MaterialRequirementDto>
            size="small"
            rowKey="materialId"
            pagination={false}
            loading={requirement.isLoading && o.status === 'PLANNED'}
            dataSource={requirement.data?.materials ?? []}
            columns={[
              { title: '#', dataIndex: 'lineNo', width: 40 },
              {
                title: 'Material',
                render: (_, m) => (
                  <Space size={4}>
                    {`${m.itemCode} — ${m.itemName}`}
                    {m.isApi && <Tag color="blue">API · {m.assayBasis === 'DRIED' ? 'dried basis' : 'as is'}</Tag>}
                    {m.isFiller && <Tag color="purple">Filler</Tag>}
                  </Space>
                ),
              },
              { title: 'Theoretical', align: 'right', render: (_, m) => `${formatDecimal(m.theoreticalQty)} ${m.uomCode}` },
              { title: 'To dispense', align: 'right', render: (_, m) => <strong>{`${formatDecimal(m.adjustedQty)} ${m.uomCode}`}</strong> },
              {
                title: 'Lots (FEFO)',
                render: (_, m) =>
                  m.lots.length === 0
                    ? '—'
                    : m.lots.map((l) => (
                        <div key={l.lotId}>
                          {`${l.lotNo}: ${formatDecimal(l.qty)}`}
                          {l.potencyPct && ` @ ${formatDecimal(l.potencyPct)} %`}
                          {l.expiryDate && ` · exp ${formatDate(l.expiryDate)}`}
                        </div>
                      )),
              },
              {
                title: 'Short',
                align: 'right',
                render: (_, m) => (
                  <Space direction="vertical" size={0}>
                    {Number(m.shortQty) > 0 ? <Tag color="red">{`${formatDecimal(m.shortQty)} ${m.uomCode}`}</Tag> : '—'}
                    {m.lotsWithoutAssay.length > 0 && <Typography.Text type="warning">{`No assay: ${m.lotsWithoutAssay.join(', ')}`}</Typography.Text>}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      )}
    </Drawer>
  );
}
