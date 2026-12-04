// Production orders (M6 task 1; 0052): the Planner plans a batch of a product; it takes the product's APPROVED master
// formula and gets its batch number (AP26-0001). The drawer shows the materials and the material requirement: API
// quantities adjusted to each lot's assay (dried basis: assay × (100 − water) ÷ 100), the filler reduced by the API
// excess. Nothing is typed by the operator; nothing is held until the batch is released.
// Task 2 (0054): the release check lists what stops the release (formula not approved, material short or held in lots
// not approved; a toll line the customer supplies short of their stock); Release stores and reserves the lot plan.
// Toll products (owner 2026-12-01): each line is supplied by the customer (their lots only) or by Albert.
import { useState } from 'react';
import { useDocumentId } from '../../lib/useDocumentId';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BatchStatus,
  CreateProductionOrderRequest,
  type MaterialRequirementDto,
  type ProductionOrderDto,
  type ProductionRequirementDto,
  type ReleaseCheckDto,
} from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { IssuesPanel } from './IssuesPanel';
import { StagesPanel } from './StagesPanel';
import { PackagingPanel } from './PackagingPanel';
import { OutputPanel } from './OutputPanel';
import { ClosePanel } from './ClosePanel';
import { BatchRecordPanel } from './BatchRecordPanel';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDecimal, toBusinessDate } from '../../lib/format';

const qKey = ['prod', 'orders'];

export function ProductionOrdersPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<ProductionOrderDto | 'new' | null>(null);
  const [openId, setOpenId] = useDocumentId();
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
      {openId && <OrderDrawer id={openId} onClose={() => setOpenId(null)} onEdit={(o) => setEditing(o)} onChanged={refresh} />}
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

function OrderDrawer({ id, onClose, onEdit, onChanged }: { id: string; onClose(): void; onEdit(o: ProductionOrderDto): void; onChanged(): Promise<void> }) {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [cancelling, setCancelling] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const order = useQuery({ queryKey: [...qKey, id], queryFn: () => api<ProductionOrderDto>(`/prod/orders/${id}`) });
  const status = order.data?.status;
  const requirement = useQuery({
    queryKey: [...qKey, id, 'requirement', status],
    queryFn: () => api<ProductionRequirementDto>(`/prod/orders/${id}/requirement`),
    enabled: status !== undefined && status !== 'CANCELLED',
  });
  const check = useQuery({
    queryKey: [...qKey, id, 'release-check'],
    queryFn: () => api<ReleaseCheckDto>(`/prod/orders/${id}/release-check`),
    enabled: status === 'PLANNED',
  });
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: [...qKey, id] });
    await onChanged();
  };
  const release = async () => {
    setReleasing(true);
    setReleaseError(null);
    try {
      const r = await api<ProductionOrderDto>(`/prod/orders/${id}/release`, { method: 'POST', idempotencyKey: newIdempotencyKey() });
      void message.success(`Batch ${r.batchNo} released; its lots are reserved`);
      await reload();
    } catch (err) {
      setReleaseError(errorText(err));
    } finally {
      setReleasing(false);
    }
  };
  const o = order.data;
  const manage = can('prod.order.manage');
  return (
    <Drawer open width={1000} onClose={onClose} title={o ? `Batch ${o.batchNo}` : 'Batch'}
      extra={
        o && (
          <Space>
            {o.status === 'PLANNED' && manage && <Button onClick={() => onEdit(o)}>Change</Button>}
            {o.status === 'PLANNED' && manage && (
              <Button type="primary" loading={releasing} disabled={check.data?.canRelease !== true} onClick={() => void release()}>Release</Button>
            )}
            {/* Owner 2026-12-01: a RELEASED batch (nothing issued) is cancelled by the Production Manager only. */}
            {((o.status === 'PLANNED' && manage) || (o.status === 'RELEASED' && can('prod.order.cancel_released'))) && (
              <Button danger onClick={() => setCancelling(true)}>Cancel batch</Button>
            )}
          </Space>
        )
      }>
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
          {o.status === 'PLANNED' && check.data && (
            check.data.canRelease ? (
              <Alert type="success" showIcon message="Release check passed: every material is covered by approved stock." />
            ) : (
              <Alert
                type="warning"
                showIcon
                message="Cannot be released yet"
                description={check.data.problems.map((p) => <div key={`${p.code}-${p.lineNo ?? ''}`}>{p.message}</div>)}
              />
            )
          )}
          {releaseError && <Alert type="error" showIcon message={releaseError} />}
          <Typography.Title level={5}>Material requirement</Typography.Title>
          {o.status === 'PLANNED' ? (
            <Alert type="info" showIcon message="A plan over today’s free approved stock (earliest expiry first). Nothing is held until the batch is released." />
          ) : (
            o.status !== 'CANCELLED' && <Alert type="info" showIcon message={`The lot plan reserved at release${o.releasedByName ? ` by ${o.releasedByName}` : ''}.`} />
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
                    {m.isFiller && <Tag color="gold">Filler</Tag>}
                    {m.suppliedBy && <Tag color={m.suppliedBy === 'CUSTOMER' ? 'purple' : 'green'}>{m.suppliedBy === 'CUSTOMER' ? 'Customer supplies' : 'Albert supplies'}</Tag>}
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
          {o.status !== 'PLANNED' && o.status !== 'CANCELLED' && <IssuesPanel order={o} onChanged={reload} />}
          {o.status !== 'PLANNED' && o.status !== 'CANCELLED' && <StagesPanel order={o} />}
          {o.status !== 'PLANNED' && o.status !== 'RELEASED' && o.status !== 'CANCELLED' && <PackagingPanel order={o} />}
          {o.status !== 'PLANNED' && o.status !== 'RELEASED' && o.status !== 'CANCELLED' && <OutputPanel order={o} onChanged={reload} />}
          {o.status !== 'PLANNED' && o.status !== 'RELEASED' && o.status !== 'CANCELLED' && <ClosePanel order={o} onChanged={reload} />}
          <BatchRecordPanel key={o.id} orderId={o.id} />
          <ReasonModal
            open={cancelling}
            title={`Cancel batch ${o.batchNo}`}
            text={o.status === 'RELEASED' ? 'Why is the batch cancelled? Its reserved lots are freed.' : 'Why is the batch cancelled?'}
            reasonRequired
            okText="Cancel batch"
            danger
            onCancel={() => setCancelling(false)}
            onSubmit={async (reason) => {
              await api(`/prod/orders/${id}/cancel`, { method: 'POST', body: { reason }, idempotencyKey: newIdempotencyKey() });
              setCancelling(false);
              await reload();
            }}
          />
        </Space>
      )}
    </Drawer>
  );
}
