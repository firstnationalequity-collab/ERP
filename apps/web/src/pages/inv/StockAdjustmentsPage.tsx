// Stock adjustments (core enhancement 4): the Warehouse Manager drafts lines under one reason code and submits;
// the approval matrix decides who approves (by value) and the last approver posts it (My approvals).
import { useState } from 'react';
import { Alert, App, Button, DatePicker, Descriptions, Form, Input, InputNumber, Modal, Select, Space, Table } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import {
  ManualAdjustmentReasons,
  StockAdjustmentRequest,
  type LotStockLookupDto,
  type Page,
  type StockAdjustmentDto,
} from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDateTime, formatPKR } from '../../lib/format';
import { useDocumentId } from '../../lib/useDocumentId';
import { AdjustmentLinesTable } from './AdjustmentLinesTable';

const label = (s: string) => s.replaceAll('_', ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase());

interface FormLine {
  stock?: string; // `${lotId}:${locationId}`
  direction?: 'IN' | 'OUT';
  qty?: string | number;
}

export function StockAdjustmentsPage() {
  const [activeId, setActiveId] = useDocumentId();
  const [editing, setEditing] = useState<'new' | 'edit' | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [search, setSearch] = useState('');
  const [form] = Form.useForm();
  const [cancelForm] = Form.useForm();
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const rows = useQuery({ queryKey: ['inv', 'adjustments'], queryFn: () => api<Page<StockAdjustmentDto>>('/inv/adjustments?pageSize=200') });
  const detail = useQuery({
    queryKey: ['inv', 'adjustments', activeId],
    enabled: !!activeId,
    queryFn: () => api<StockAdjustmentDto>(`/inv/adjustments/${activeId}`),
  });
  const active = detail.data ?? null;
  const stock = useQuery({
    queryKey: ['inv', 'lot-stock', search],
    enabled: editing !== null && search.trim().length >= 2,
    queryFn: () => api<LotStockLookupDto[]>(`/inv/lot-stock?search=${encodeURIComponent(search.trim())}`),
  });
  const stockOptions = new Map<string, string>();
  for (const l of editing === 'edit' ? (active?.lines ?? []) : []) {
    stockOptions.set(`${l.lotId}:${l.locationId}`, `${l.lotNo} · ${l.itemCode} · ${l.locationCode}`);
  }
  for (const s of stock.data ?? []) {
    stockOptions.set(`${s.lotId}:${s.locationId}`, `${s.lotNo} · ${s.itemCode} · ${s.locationCode} · on hand ${s.qty} ${s.uomCode} (${s.status})`);
  }

  const refresh = async (id: string) => {
    setActiveId(id);
    await qc.invalidateQueries({ queryKey: ['inv'] });
  };
  const act = async (path: string, body: object = {}) => {
    try {
      const row = await api<StockAdjustmentDto>(path, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
      await refresh(row.id);
    } catch (err) {
      void message.error(errorText(err));
    }
  };
  const openForm = (mode: 'new' | 'edit') => {
    form.resetFields();
    if (mode === 'edit' && active) {
      form.setFieldsValue({
        adjustmentDate: dayjs(active.adjustmentDate),
        reasonCode: active.reasonCode,
        notes: active.notes ?? undefined,
        lines: active.lines.map((l) => ({ stock: `${l.lotId}:${l.locationId}`, direction: l.direction, qty: l.qty })),
      });
    } else {
      form.setFieldsValue({ adjustmentDate: dayjs(), lines: [{ direction: 'OUT' }] });
    }
    setEditing(mode);
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <PageHeader title="Stock adjustments" />
      {can('inv.adjustment.request') && <Button type="primary" onClick={() => openForm('new')}>New adjustment</Button>}
      {rows.isError && <Alert type="error" showIcon message={errorText(rows.error)} />}
      <Table<StockAdjustmentDto>
        rowKey="id"
        loading={rows.isLoading}
        dataSource={rows.data?.items ?? []}
        columns={[
          { title: 'Adjustment', dataIndex: 'docNo' },
          { title: 'Date', render: (_, r) => formatDate(r.adjustmentDate) },
          { title: 'Reason', render: (_, r) => label(r.reasonCode) },
          { title: 'Count sheet', dataIndex: 'cycleCountDocNo' },
          { title: 'Value', align: 'right', render: (_, r) => (r.valuePkr === null ? '' : formatPKR(r.valuePkr)) },
          { title: 'Status', render: (_, r) => <StatusTag status={r.status} /> },
          { title: 'Action', render: (_, r) => <Button onClick={() => setActiveId(r.id)}>Open</Button> },
        ]}
      />

      <Modal
        width={960}
        open={!!activeId && editing === null && !cancelling}
        title={active?.docNo}
        onCancel={() => setActiveId(null)}
        footer={
          active && can('inv.adjustment.request') && (
            <Space>
              {active.status === 'DRAFT' && !active.cycleCountId && <Button onClick={() => openForm('edit')}>Edit</Button>}
              {active.status === 'DRAFT' && (
                <Button type="primary" onClick={() => act(`/inv/adjustments/${active.id}/submit`)}>Submit for approval</Button>
              )}
              {['DRAFT', 'PENDING_APPROVAL'].includes(active.status) && (
                <Button danger onClick={() => { cancelForm.resetFields(); setCancelling(true); }}>Cancel adjustment</Button>
              )}
            </Space>
          )
        }
      >
        {detail.isError && <Alert showIcon type="error" message={errorText(detail.error)} />}
        {active && (
          <>
            <Descriptions column={2} size="small" items={[
              { key: 'status', label: 'Status', children: <StatusTag status={active.status} /> },
              { key: 'date', label: 'Date', children: formatDate(active.adjustmentDate) },
              { key: 'reason', label: 'Reason', children: label(active.reasonCode) },
              { key: 'count', label: 'Count sheet', children: active.cycleCountDocNo ?? '—' },
              { key: 'value', label: 'Value for approval', children: active.valuePkr === null ? '—' : formatPKR(active.valuePkr) },
              { key: 'by', label: 'Requested by', children: `${active.createdByName}, ${formatDateTime(active.createdAt)}` },
              { key: 'posted', label: 'Posted', children: active.postedByName ? `${active.postedByName}, ${formatDateTime(active.postedAt)}` : '—' },
              { key: 'journal', label: 'Journal', children: active.journalDocNo ?? '—' },
              { key: 'notes', label: 'Notes', children: active.notes ?? '—', span: 2 },
            ]} />
            {active.status === 'PENDING_APPROVAL' && (
              <Alert style={{ margin: '8px 0' }} showIcon type="info" message="Waiting in My approvals. The last approver posts the stock movements and the journal." />
            )}
            <AdjustmentLinesTable lines={active.lines} />
          </>
        )}
      </Modal>

      <Modal
        width={900}
        open={editing !== null}
        title={editing === 'new' ? 'New stock adjustment' : `Edit ${active?.docNo ?? ''}`}
        onCancel={() => setEditing(null)}
        onOk={() => form.submit()}
        destroyOnClose
      >
        <Form
          form={form}
          layout="vertical"
          preserve={false}
          onFinish={async (values: { adjustmentDate: dayjs.Dayjs; reasonCode: string; notes?: string; lines?: FormLine[] }) => {
            try {
              const body = StockAdjustmentRequest.parse({
                adjustmentDate: values.adjustmentDate.format('YYYY-MM-DD'),
                reasonCode: values.reasonCode,
                notes: values.notes || undefined,
                lines: (values.lines ?? []).map((l) => {
                  const [lotId, locationId] = (l.stock ?? ':').split(':');
                  return { lotId, locationId, direction: l.direction, qty: String(l.qty ?? '') };
                }),
              });
              const row =
                editing === 'edit' && active
                  ? await api<StockAdjustmentDto>(`/inv/adjustments/${active.id}`, { method: 'PATCH', body })
                  : await api<StockAdjustmentDto>('/inv/adjustments', { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
              setEditing(null);
              await refresh(row.id);
            } catch (err) {
              void message.error(errorText(err));
            }
          }}
        >
          <Space wrap>
            <Form.Item name="adjustmentDate" label="Date" rules={[{ required: true }]}>
              <DatePicker format="DD-MM-YYYY" disabledDate={(d) => d.isAfter(dayjs(), 'day')} />
            </Form.Item>
            <Form.Item name="reasonCode" label="Reason" rules={[{ required: true }]} style={{ minWidth: 220 }}>
              <Select options={ManualAdjustmentReasons.map((value) => ({ value, label: label(value) }))} />
            </Form.Item>
          </Space>
          <Form.Item name="notes" label="Notes"><Input.TextArea maxLength={500} /></Form.Item>
          <Form.List name="lines">
            {(fields, { add, remove }) => (
              <>
                {fields.map((f) => (
                  <Space key={f.key} align="start" wrap>
                    <Form.Item name={[f.name, 'stock']} label="Lot at location" rules={[{ required: true }]} style={{ width: 460 }}>
                      <Select
                        showSearch
                        filterOption={false}
                        placeholder="Type 2+ characters of the lot number"
                        onSearch={setSearch}
                        loading={stock.isFetching}
                        options={[...stockOptions].map(([value, text]) => ({ value, label: text }))}
                      />
                    </Form.Item>
                    <Form.Item name={[f.name, 'direction']} label="In / out" rules={[{ required: true }]}>
                      <Select style={{ width: 90 }} options={[{ value: 'OUT', label: 'Out' }, { value: 'IN', label: 'In' }]} />
                    </Form.Item>
                    <Form.Item name={[f.name, 'qty']} label="Quantity" rules={[{ required: true }]}>
                      <InputNumber<string> stringMode min="0.0001" step="1" style={{ width: 140 }} />
                    </Form.Item>
                    <Button style={{ marginTop: 30 }} onClick={() => remove(f.name)} disabled={fields.length === 1}>Remove</Button>
                  </Space>
                ))}
                <Button onClick={() => add({ direction: 'OUT' })}>Add line</Button>
              </>
            )}
          </Form.List>
        </Form>
      </Modal>

      <Modal
        open={cancelling}
        title={`Cancel ${active?.docNo ?? ''}`}
        onCancel={() => setCancelling(false)}
        onOk={() => cancelForm.submit()}
        destroyOnClose
      >
        <Form form={cancelForm} layout="vertical" preserve={false} onFinish={async (v: { reason: string }) => {
          if (!active) return;
          await act(`/inv/adjustments/${active.id}/cancel`, { reason: v.reason });
          setCancelling(false);
        }}>
          <Form.Item name="reason" label="Reason" rules={[{ required: true, min: 3 }]}><Input.TextArea maxLength={500} /></Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
