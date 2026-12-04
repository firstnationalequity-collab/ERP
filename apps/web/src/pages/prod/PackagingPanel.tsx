// Printed packaging reconciliation (owner 2026-12-04, PRD-06; 0098): for each printed PM item of the batch, issued =
// used + destroyed + returned within the tolerance (setting prod.packaging.tolerance_pct); outside it an OPEN deviation
// of the batch is named. The checker verifies the output only once every printed item issued is reconciled.
import { useState } from 'react';
import { Alert, Input, Modal, Button, Select, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { scaled4, type BatchOpenDeviationDto, type BatchPackagingDto, type PackagingLineDto, type ProductionOrderDto } from '@albert/shared';
import { api, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { formatDateTime, formatDecimal } from '../../lib/format';

interface Entry {
  line: PackagingLineDto;
  used: string;
  destroyed: string;
  deviationId: string | undefined;
  notes: string;
}
const NUMBER = /^\d{1,14}(\.\d{1,4})?$/;

/** Difference (scaled by 10^4) and whether it is within the tolerance; null until both counts are numbers. */
function preview(e: Entry, tolerancePct: string): { difference: bigint; within: boolean } | null {
  if (!NUMBER.test(e.used) || !NUMBER.test(e.destroyed)) return null;
  const issued = scaled4(e.line.issuedQty);
  const difference = issued - scaled4(e.used) - scaled4(e.destroyed) - scaled4(e.line.returnedQty);
  const abs = difference < 0n ? -difference : difference;
  // |difference| ≤ issued × tolerance / 100, all scaled by 10^4.
  return { difference, within: abs * 100n * 10000n <= issued * scaled4(tolerancePct) };
}
const unscale = (v: bigint) => {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(5, '0');
  return `${neg ? '-' : ''}${s.slice(0, -4)}.${s.slice(-4)}`;
};

export function PackagingPanel({ order }: { order: ProductionOrderDto }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const key = ['prod', 'orders', order.id, 'packaging'];
  const data = useQuery({ queryKey: key, queryFn: () => api<BatchPackagingDto>(`/prod/orders/${order.id}/packaging`) });
  const [form, setForm] = useState<Entry | null>(null);
  const [signing, setSigning] = useState<Entry | null>(null);
  const d = data.data;
  const check = form && d ? preview(form, d.tolerancePct) : null;
  const openDeviations = useQuery({
    queryKey: ['prod', 'orders', order.id, 'open-deviations'],
    enabled: check !== null && !check.within,
    queryFn: () => api<BatchOpenDeviationDto[]>(`/prod/orders/${order.id}/open-deviations`),
  });
  if (!d || d.lines.length === 0) return null;
  const canReconcile = can('prod.stage.sign') && order.status === 'IN_PROCESS';

  const submit = async (e: Entry, signature: unknown) => {
    const p = preview(e, d.tolerancePct);
    await api(`/prod/orders/${order.id}/packaging`, {
      method: 'POST',
      idempotencyKey: newIdempotencyKey(),
      body: {
        itemId: e.line.itemId,
        usedQty: e.used,
        destroyedQty: e.destroyed,
        deviationId: p && !p.within ? (e.deviationId ?? null) : null,
        notes: e.notes.trim() || null,
        signature,
      },
    });
    setSigning(null);
    await qc.invalidateQueries({ queryKey: key });
    await qc.invalidateQueries({ queryKey: ['prod', 'orders', order.id, 'outputs'] });
  };

  const open = d.lines.filter((l) => l.needsReconciliation);
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>Printed packaging reconciliation</Typography.Title>
      <Typography.Text type="secondary">{`Issued = used + destroyed + returned, within ${formatDecimal(d.tolerancePct, 2)} % of the issued quantity; outside it an open deviation of the batch is named.`}</Typography.Text>
      {open.length > 0 && <Alert type="warning" showIcon message={`Reconcile ${open.map((l) => l.itemCode).join(', ')} before the output is verified.`} />}
      <Table<PackagingLineDto>
        size="small"
        rowKey="itemId"
        pagination={false}
        dataSource={d.lines}
        columns={[
          { title: 'Printed item', render: (_, l) => `${l.itemCode} — ${l.itemName}` },
          { title: 'Issued', render: (_, l) => `${formatDecimal(l.issuedQty)} ${l.uomCode}` },
          { title: 'Returned', render: (_, l) => formatDecimal(l.returnedQty) },
          { title: 'Used', render: (_, l) => (l.latest ? formatDecimal(l.latest.usedQty) : '—') },
          { title: 'Destroyed', render: (_, l) => (l.latest ? formatDecimal(l.latest.destroyedQty) : '—') },
          {
            title: 'Difference',
            render: (_, l) =>
              l.latest ? (
                <Space direction="vertical" size={0}>
                  <Tag color={l.latest.withinTolerance ? 'green' : 'red'}>{`${formatDecimal(l.latest.differenceQty)}${l.latest.withinTolerance ? '' : ' — outside tolerance'}`}</Tag>
                  {l.latest.deviationDocNo && <Typography.Text type="secondary">{`Deviation ${l.latest.deviationDocNo}`}</Typography.Text>}
                </Space>
              ) : (
                '—'
              ),
          },
          {
            title: 'Reconciled',
            render: (_, l) => (
              <Space direction="vertical" size={0}>
                {l.latest && <Typography.Text type="secondary">{`${l.latest.recordedByName ?? l.latest.recordedBy} · ${formatDateTime(l.latest.recordedAt)}`}</Typography.Text>}
                {l.needsReconciliation && <Tag color="orange">{l.latest ? 'Issues changed: reconcile again' : 'Not reconciled'}</Tag>}
                {canReconcile && (
                  <Button size="small" onClick={() => setForm({ line: l, used: '', destroyed: '', deviationId: undefined, notes: '' })}>
                    Reconcile
                  </Button>
                )}
              </Space>
            ),
          },
        ]}
      />
      {form && (
        <Modal
          open
          title={`Reconcile ${form.line.itemCode} — batch ${order.batchNo}`}
          okText="Continue to e-signature"
          okButtonProps={{ disabled: check === null || (!check.within && !form.deviationId) }}
          onCancel={() => setForm(null)}
          onOk={() => {
            setSigning(form);
            setForm(null);
          }}
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <Typography.Text>{`Issued ${formatDecimal(form.line.issuedQty)} ${form.line.uomCode}, returned to store ${formatDecimal(form.line.returnedQty)}`}</Typography.Text>
            <Input addonBefore="Used" addonAfter={form.line.uomCode} inputMode="decimal" value={form.used} onChange={(e) => setForm({ ...form, used: e.target.value.trim() })} aria-label="Used quantity" />
            <Input addonBefore="Destroyed" addonAfter={form.line.uomCode} inputMode="decimal" value={form.destroyed} onChange={(e) => setForm({ ...form, destroyed: e.target.value.trim() })} aria-label="Destroyed quantity" />
            {check && (
              <Alert
                type={check.within ? 'success' : 'error'}
                showIcon
                message={`Difference ${unscale(check.difference)} ${form.line.uomCode}: ${check.within ? 'within the tolerance' : 'outside the tolerance — name an open deviation of this batch (raise one in QA → Deviations)'}`}
              />
            )}
            {check && !check.within && (
              <Select
                style={{ width: '100%' }}
                placeholder="Open deviation of the batch"
                aria-label="Deviation"
                loading={openDeviations.isLoading}
                value={form.deviationId}
                options={(openDeviations.data ?? []).map((x) => ({ value: x.id, label: `${x.docNo} — ${x.description}` }))}
                onChange={(v: string) => setForm({ ...form, deviationId: v })}
              />
            )}
            <Input.TextArea placeholder="Notes (counts, destruction witness)" maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} aria-label="Notes" />
          </Space>
        </Modal>
      )}
      <ESignModal
        open={signing !== null}
        title={signing ? `Reconcile ${signing.line.itemCode}` : ''}
        meaning="PERFORMED"
        summary="You sign that the used and destroyed quantities were counted. Unused printed material is returned to store through Dispensing (Return), not here."
        okText="Sign"
        onCancel={() => setSigning(null)}
        onSubmit={async ({ signature }) => submit(signing!, signature)}
      />
    </Space>
  );
}
