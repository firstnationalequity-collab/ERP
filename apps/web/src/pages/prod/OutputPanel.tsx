// Output / yield (M6 task 5; 0057): the doer records the quantity and signs (PERFORMED) — nothing is created; a
// different user holding prod.output.verify verifies (REVIEWED: the FG lot is created in QUARANTINE and FG_OUTPUT is
// posted) or rejects it (REJECTED, with the reason). Output waits for every stage to be signed and every issue to be
// verified (owner 2026-12-01).
import { useState } from 'react';
import { Alert, Button, Descriptions, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import { FinancialImpact } from '../../components/FinancialImpact';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProductionOrderDto, ProductionOutputDto, ProductionOutputsDto } from '@albert/shared';
import { api, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { RefSelect } from '../../components/RefSelect';
import { formatDate, formatDateTime, formatDecimal } from '../../lib/format';

interface Entry {
  qty: string;
  locationId: string | undefined;
  mfgDate: string;
  notes: string;
}
type Pending = { kind: 'record'; entry: Entry } | { kind: 'verify' | 'reject'; output: ProductionOutputDto };

export function OutputPanel({ order, onChanged }: { order: ProductionOrderDto; onChanged: () => void }) {
  const { can, user } = useAuth();
  const qc = useQueryClient();
  const key = ['prod', 'orders', order.id, 'outputs'];
  const data = useQuery({ queryKey: key, queryFn: () => api<ProductionOutputsDto>(`/prod/orders/${order.id}/outputs`) });
  const [form, setForm] = useState<Entry | null>(null);
  const [signing, setSigning] = useState<Pending | null>(null);
  const d = data.data;
  const canRecord = can('prod.stage.sign') && d !== undefined && d.blockers.length === 0;

  const submit = async (p: Pending, signature: unknown) => {
    const base = `/prod/orders/${order.id}/outputs`;
    const opts = { method: 'POST' as const, idempotencyKey: newIdempotencyKey() };
    if (p.kind === 'record') {
      await api(base, {
        ...opts,
        body: { qty: p.entry.qty, locationId: p.entry.locationId, mfgDate: p.entry.mfgDate || undefined, notes: p.entry.notes.trim() || null, signature },
      });
    } else {
      await api(`${base}/${p.output.id}/${p.kind}`, { ...opts, body: { signature } });
    }
    setSigning(null);
    await qc.invalidateQueries({ queryKey: key });
    onChanged();
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>Output and yield</Typography.Title>
      {d && (
        <Typography.Text type="secondary">
          {`Theoretical output ${d.theoreticalQty ? formatDecimal(d.theoreticalQty) : '—'}; yield range ${d.yieldMinPct ? `${formatDecimal(d.yieldMinPct, 2)}–${formatDecimal(d.yieldMaxPct!, 2)} %` : 'not set'}`}
        </Typography.Text>
      )}
      {d && d.blockers.length > 0 && d.outputs.every((o) => o.status === 'REJECTED') && (
        <Alert type="info" showIcon message="Output cannot be recorded yet" description={d.blockers.join('; ')} />
      )}
      {canRecord && (
        <Button type="primary" style={{ alignSelf: 'flex-start' }} onClick={() => setForm({ qty: '', locationId: undefined, mfgDate: '', notes: '' })}>
          Record output
        </Button>
      )}
      <Table<ProductionOutputDto>
        size="small"
        rowKey="id"
        pagination={false}
        loading={data.isLoading}
        dataSource={d?.outputs ?? []}
        locale={{ emptyText: 'No output recorded' }}
        expandable={{
          rowExpandable: (o) => Boolean(o.notes || o.rejectReason || (o.movementId && can('fin.view'))),
          expandedRowRender: (o) => (
            <><Descriptions size="small" column={1}>
              {o.notes && <Descriptions.Item label="Notes">{o.notes}</Descriptions.Item>}
              {o.rejectReason && <Descriptions.Item label="Rejected because">{o.rejectReason}</Descriptions.Item>}
            </Descriptions>
            {o.movementId && <FinancialImpact sourceType="PROD_ORDER" sourceId={order.id} movementId={o.movementId}
              events={['FG_OUTPUT', 'ROUNDING_DIFFERENCE']} />}</>
          ),
        }}
        columns={[
          { title: 'Quantity', render: (_, o) => `${formatDecimal(o.qty)} ${o.uomCode}` },
          {
            title: 'Yield',
            render: (_, o) => <Tag color={o.yieldInRange ? 'green' : 'red'}>{`${formatDecimal(o.yieldPct, 2)} %${o.yieldInRange ? '' : ' — out of range: deviation before close'}`}</Tag>,
          },
          { title: 'Mfg / expiry', render: (_, o) => `${formatDate(o.mfgDate)} / ${formatDate(o.expiryDate)}` },
          { title: 'Recorded', render: (_, o) => `${o.recordedByName ?? o.recordedBy} · ${formatDateTime(o.recordedAt)}` },
          {
            title: 'Check',
            render: (_, o) => {
              if (o.status === 'SIGNED') {
                return can('prod.output.verify') && user?.id !== o.recordedBy ? (
                  <Space wrap>
                    <Button size="small" type="primary" onClick={() => setSigning({ kind: 'verify', output: o })}>Verify</Button>
                    <Button size="small" danger onClick={() => setSigning({ kind: 'reject', output: o })}>Reject</Button>
                  </Space>
                ) : (
                  <Tag color="orange">Waiting for the checker</Tag>
                );
              }
              return (
                <Space direction="vertical" size={0}>
                  <Tag color={o.status === 'VERIFIED' ? 'green' : 'red'}>{`${o.status} by ${o.checkedByName ?? o.checkedBy}`}</Tag>
                  {o.lotNo && <Typography.Text type="secondary">{`FG lot ${o.lotNo} (${o.lotStatus}), value ${formatDecimal(o.outputValue ?? '0', 2)}`}</Typography.Text>}
                </Space>
              );
            },
          },
        ]}
      />
      {form && (
        <Modal
          open
          title={`Record output of batch ${order.batchNo}`}
          okText="Continue to e-signature"
          okButtonProps={{ disabled: !form.qty || !form.locationId }}
          onCancel={() => setForm(null)}
          onOk={() => {
            setSigning({ kind: 'record', entry: form });
            setForm(null);
          }}
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <Input addonBefore="Quantity" addonAfter={d?.outputs[0]?.uomCode ?? 'base unit'} inputMode="decimal" value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value.trim() })} aria-label="Quantity" />
            <RefSelect path="/master/locations" value={form.locationId} onChange={(v) => setForm({ ...form, locationId: v ?? undefined })} placeholder="FG quarantine location" aria-label="Location" />
            <Input addonBefore="Mfg date" type="date" value={form.mfgDate} onChange={(e) => setForm({ ...form, mfgDate: e.target.value })} aria-label="Manufacturing date" />
            <Input.TextArea placeholder="Notes (rejects, counts)" maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} aria-label="Notes" />
          </Space>
        </Modal>
      )}
      <ESignModal
        open={signing !== null}
        title={signing?.kind === 'record' ? `Output of batch ${order.batchNo}` : signing ? `${signing.kind === 'verify' ? 'Verify' : 'Reject'} output ${formatDecimal(signing.output.qty)}` : ''}
        meaning={signing?.kind === 'verify' ? 'REVIEWED' : signing?.kind === 'reject' ? 'REJECTED' : 'PERFORMED'}
        summary={
          signing?.kind === 'record'
            ? 'You sign that this is the counted output of the batch. A different person verifies it; only then is the FG lot created.'
            : signing?.kind === 'reject'
              ? 'The reason is recorded; the output is recorded again.'
              : 'You sign that you checked the count. The FG lot is created in QUARANTINE and posted to stock.'
        }
        okText={signing?.kind === 'reject' ? 'Reject' : 'Sign'}
        onCancel={() => setSigning(null)}
        onSubmit={async ({ signature }) => submit(signing!, signature)}
      />
    </Space>
  );
}
