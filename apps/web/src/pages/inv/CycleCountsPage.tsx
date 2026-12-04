// Cycle counts (core enhancement 4): a count sheet per location and / or ABC class, counted blind; at submit the
// variance is fixed; the Warehouse Manager proposes a COUNT_VARIANCE adjustment from it, approved in My approvals.
import { useState } from 'react';
import { Alert, App, Button, Descriptions, Form, Input, InputNumber, Modal, Select, Space, Table } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AbcClass, CreateCycleCountRequest, type CycleCountDto, type CycleCountLineDto, type Page } from '@albert/shared';
import { Link } from 'react-router-dom';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { formatDateTime, formatDecimal } from '../../lib/format';
import { useDocumentId } from '../../lib/useDocumentId';

export function CycleCountsPage() {
  const [activeId, setActiveId] = useDocumentId();
  const [creating, setCreating] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [form] = Form.useForm();
  const [cancelForm] = Form.useForm();
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const rows = useQuery({ queryKey: ['inv', 'cycle-counts'], queryFn: () => api<Page<CycleCountDto>>('/inv/cycle-counts?pageSize=200') });
  const detail = useQuery({
    queryKey: ['inv', 'cycle-counts', activeId],
    enabled: !!activeId,
    queryFn: () => api<CycleCountDto>(`/inv/cycle-counts/${activeId}`),
  });
  const active = detail.data ?? null;
  const counting = active?.status === 'OPEN' && can('inv.movement.post');

  const refresh = async (id: string) => {
    setActiveId(id);
    await qc.invalidateQueries({ queryKey: ['inv'] });
  };
  const run = async (work: () => Promise<CycleCountDto>) => {
    try {
      const row = await work();
      await refresh(row.id);
    } catch (err) {
      void message.error(errorText(err));
    }
  };
  const post = (path: string, body: object = {}) => api<CycleCountDto>(path, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
  const saveCounts = async (id: string) => {
    const lines = Object.entries(counts).filter(([, v]) => v !== '').map(([lineId, countedQty]) => ({ lineId, countedQty }));
    if (lines.length === 0) return;
    await api<CycleCountDto>(`/inv/cycle-counts/${id}/counts`, { method: 'PUT', body: { lines } });
    setCounts({});
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <PageHeader title="Cycle counts" />
      {can('inv.adjustment.request') && <Button type="primary" onClick={() => { form.resetFields(); setCreating(true); }}>New count sheet</Button>}
      {rows.isError && <Alert type="error" showIcon message={errorText(rows.error)} />}
      <Table<CycleCountDto>
        rowKey="id"
        loading={rows.isLoading}
        dataSource={rows.data?.items ?? []}
        columns={[
          { title: 'Count sheet', dataIndex: 'docNo' },
          { title: 'Location', render: (_, r) => r.locationCode ?? 'All' },
          { title: 'ABC class', render: (_, r) => r.abcClass ?? 'All' },
          { title: 'Lines', dataIndex: 'lineCount' },
          { title: 'Variances', render: (_, r) => (r.status === 'OPEN' ? '' : r.varianceLines) },
          { title: 'Adjustment', dataIndex: 'adjustmentDocNo' },
          { title: 'Status', render: (_, r) => <StatusTag status={r.status} /> },
          { title: 'Action', render: (_, r) => <Button onClick={() => { setCounts({}); setActiveId(r.id); }}>Open</Button> },
        ]}
      />

      <Modal
        width={1100}
        open={!!activeId && !cancelling}
        title={active?.docNo}
        onCancel={() => setActiveId(null)}
        footer={
          active && (
            <Space>
              {counting && (
                <Button onClick={() => run(async () => { await saveCounts(active.id); return active; })} disabled={Object.keys(counts).length === 0}>
                  Save counts
                </Button>
              )}
              {counting && (
                <Button type="primary" onClick={() => run(async () => { await saveCounts(active.id); return post(`/inv/cycle-counts/${active.id}/submit`); })}>
                  Submit count
                </Button>
              )}
              {active.status === 'COUNTED' && can('inv.adjustment.request') && (
                <Button type="primary" onClick={() => run(() => post(`/inv/cycle-counts/${active.id}/propose`))}>Propose adjustment</Button>
              )}
              {active.status === 'OPEN' && can('inv.adjustment.request') && (
                <Button danger onClick={() => { cancelForm.resetFields(); setCancelling(true); }}>Cancel sheet</Button>
              )}
            </Space>
          )
        }
      >
        {detail.isError && <Alert showIcon type="error" message={errorText(detail.error)} />}
        {active && (
          <>
            <Descriptions column={3} size="small" items={[
              { key: 'status', label: 'Status', children: <StatusTag status={active.status} /> },
              { key: 'location', label: 'Location', children: active.locationCode ?? 'All' },
              { key: 'class', label: 'ABC class', children: active.abcClass ?? 'All' },
              { key: 'by', label: 'Sheet by', children: `${active.createdByName}, ${formatDateTime(active.createdAt)}` },
              { key: 'counted', label: 'Counted by', children: active.countedByName ? `${active.countedByName}, ${formatDateTime(active.countedAt)}` : '—' },
              {
                key: 'adj',
                label: 'Adjustment',
                children: active.adjustmentId ? <Link to={`/inv/adjustments?id=${active.adjustmentId}`}>{active.adjustmentDocNo}</Link> : '—',
              },
            ]} />
            {counting && (
              <Alert style={{ margin: '8px 0' }} showIcon type="info"
                message="Blind count: enter what is on the shelf for every line (0 if the lot is not there). The book quantity is shown only after submit." />
            )}
            <Table<CycleCountLineDto>
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={active.lines}
              columns={[
                { title: '#', dataIndex: 'lineNo', width: 48 },
                { title: 'Location', dataIndex: 'locationCode' },
                { title: 'Item', render: (_, l) => `${l.itemCode} — ${l.itemName}` },
                { title: 'Lot', dataIndex: 'lotNo' },
                { title: 'Lot status', render: (_, l) => (l.lotStatus ? <StatusTag status={l.lotStatus} /> : '') },
                { title: 'Class', dataIndex: 'abcClass', width: 60 },
                { title: 'On the sheet', align: 'right', render: (_, l) => (l.sheetQty === null ? '' : formatDecimal(l.sheetQty, 4)) },
                {
                  title: 'Counted',
                  align: 'right',
                  render: (_, l) =>
                    counting ? (
                      <InputNumber<string>
                        stringMode
                        min="0"
                        style={{ width: 130 }}
                        value={counts[l.id] ?? l.countedQty ?? undefined}
                        onChange={(v) => setCounts((c) => ({ ...c, [l.id]: v ?? '' }))}
                        addonAfter={l.uomCode}
                      />
                    ) : (
                      formatDecimal(l.countedQty, 4)
                    ),
                },
                { title: 'Book at submit', align: 'right', render: (_, l) => formatDecimal(l.systemQty, 4) },
                {
                  title: 'Variance',
                  align: 'right',
                  render: (_, l) => (l.variance === null ? '' : <span style={{ color: l.variance.startsWith('-') ? '#cf1322' : undefined }}>{formatDecimal(l.variance, 4)}</span>),
                },
              ]}
            />
          </>
        )}
      </Modal>

      <Modal open={creating} title="New count sheet" onCancel={() => setCreating(false)} onOk={() => form.submit()} destroyOnClose>
        <Form form={form} layout="vertical" preserve={false} onFinish={async (values: unknown) => {
          await run(async () => {
            const row = await post('/inv/cycle-counts', CreateCycleCountRequest.parse(values));
            setCreating(false);
            return row;
          });
        }}>
          <Form.Item name="locationId" label="Location (empty: every location)">
            <RefSelect path="/master/locations" onChange={(v) => form.setFieldsValue({ locationId: v })} />
          </Form.Item>
          <Form.Item name="abcClass" label="ABC class (empty: every class)">
            <Select allowClear options={AbcClass.map((value) => ({ value, label: value }))} />
          </Form.Item>
          <Form.Item name="notes" label="Notes"><Input.TextArea maxLength={500} /></Form.Item>
        </Form>
      </Modal>

      <Modal open={cancelling} title={`Cancel ${active?.docNo ?? ''}`} onCancel={() => setCancelling(false)} onOk={() => cancelForm.submit()} destroyOnClose>
        <Form form={cancelForm} layout="vertical" preserve={false} onFinish={async (v: { reason: string }) => {
          if (!active) return;
          await run(() => post(`/inv/cycle-counts/${active.id}/cancel`, { reason: v.reason }));
          setCancelling(false);
        }}>
          <Form.Item name="reason" label="Reason" rules={[{ required: true, min: 3 }]}><Input.TextArea maxLength={500} /></Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
