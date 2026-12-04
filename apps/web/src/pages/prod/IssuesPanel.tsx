// Dispensing (M6 task 3; 0055): the Storekeeper scans a planned lot, enters the weighed quantity and signs (PERFORMED);
// a different person verifies the weighing (REVIEWED). Unused material goes back with a reason. The lot plan decides
// what may be issued (FEFO within a line, never more than planned). An extra issue (core enhancement 2; 0075) goes
// beyond the plan once a line's planned lots are fully issued: reason + the Production Manager's witness signature.
import { useState } from 'react';
import { FinancialImpact } from '../../components/FinancialImpact';
import { Alert, App, Button, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchOpenDeviationDto, MaterialIssueDto, ProductionOrderDto } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { RefSelect } from '../../components/RefSelect';
import { formatDecimal } from '../../lib/format';

export function IssuesPanel({ order, onChanged }: { order: ProductionOrderDto; onChanged(): Promise<void> }) {
  const { can, user } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const key = ['prod', 'orders', order.id, 'issues'];
  const issues = useQuery({ queryKey: key, queryFn: () => api<MaterialIssueDto[]>(`/prod/orders/${order.id}/issues`) });
  const [barcode, setBarcode] = useState('');
  const [qty, setQty] = useState('');
  const [signing, setSigning] = useState(false);
  const [verifying, setVerifying] = useState<MaterialIssueDto | null>(null);
  const [returning, setReturning] = useState(false);
  const [extra, setExtra] = useState(false);
  const [extraLine, setExtraLine] = useState<string | undefined>();
  const [extraReason, setExtraReason] = useState('');
  const [extraDeviation, setExtraDeviation] = useState<string | undefined>();
  // 0077: above prod.extra_issue.deviation_pct of the line's plan the extra issue names an OPEN deviation of the batch.
  const openDeviations = useQuery({
    queryKey: ['prod', 'orders', order.id, 'open-deviations'],
    enabled: extra,
    queryFn: () => api<BatchOpenDeviationDto[]>(`/prod/orders/${order.id}/open-deviations`),
  });
  const [error, setError] = useState<string | null>(null);
  const canIssue = can('inv.movement.post') && (order.status === 'RELEASED' || order.status === 'IN_PROCESS');
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: key });
    await onChanged();
  };
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>Dispensing</Typography.Title>
      {canIssue && (
        <Space wrap>
          <Input autoFocus placeholder="Scan lot label" value={barcode} onChange={(e) => setBarcode(e.target.value)} style={{ width: 220 }} aria-label="Lot barcode" />
          <Input placeholder="Weighed quantity" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value.trim())} style={{ width: 160 }} aria-label="Quantity" />
          <Button type="primary" disabled={!barcode.trim() || !qty} onClick={() => setSigning(true)}>Issue and sign</Button>
          <Button disabled={!barcode.trim() || !qty} onClick={() => { setExtraLine(undefined); setExtraReason(''); setExtraDeviation(undefined); setExtra(true); }}>Extra issue…</Button>
          {order.status === 'IN_PROCESS' && <Button onClick={() => setReturning(true)}>Return to store</Button>}
        </Space>
      )}
      {error && <Alert type="error" showIcon message={error} closable onClose={() => setError(null)} />}
      <Table<MaterialIssueDto>
        size="small"
        rowKey="id"
        pagination={false}
        loading={issues.isLoading}
        dataSource={issues.data ?? []}
        expandable={can('fin.view') ? { expandedRowRender: (issue) =>
          <FinancialImpact sourceType="PROD_ORDER" sourceId={order.id} movementId={issue.movementId}
            events={[issue.kind === 'ISSUE' ? 'MATERIAL_ISSUE' : 'MATERIAL_RETURN', 'ROUNDING_DIFFERENCE']} /> } : undefined}
        locale={{ emptyText: 'Nothing issued yet' }}
        columns={[
          { title: 'Line', dataIndex: 'materialLineNo', width: 50 },
          {
            title: 'Material',
            render: (_, i) => (
              <>
                {i.itemCode} — {i.itemName}{' '}
                {i.extra && i.kind === 'ISSUE' && <Tag color="purple" title={`${i.reason ?? ''} · authorised by ${i.authorizedByName ?? ''}`}>EXTRA</Tag>}
              </>
            ),
          },
          { title: 'Lot', dataIndex: 'lotNo' },
          { title: 'Qty', align: 'right', render: (_, i) => `${i.kind === 'RETURN' ? '−' : ''}${formatDecimal(i.qty)} ${i.uomCode}` },
          { title: 'By', render: (_, i) => i.doneByName ?? i.doneBy },
          {
            title: 'Checked',
            render: (_, i) =>
              i.kind === 'RETURN' ? (
                <Tag>Return: {i.reason}</Tag>
              ) : i.status === 'VERIFIED' ? (
                <Tag color="green">{`Verified by ${i.verifiedByName ?? i.verifiedBy}`}</Tag>
              ) : can('prod.stage.sign') && user?.id !== i.doneBy ? (
                <Button size="small" onClick={() => setVerifying(i)}>Verify</Button>
              ) : (
                <Tag color="orange">Waiting for a checker</Tag>
              ),
          },
        ]}
      />
      <ESignModal
        open={signing}
        title={`Issue ${qty} of lot ${barcode} to ${order.batchNo}`}
        meaning="PERFORMED"
        summary="You sign that you weighed and dispensed this quantity. A second person verifies it."
        okText="Issue"
        onCancel={() => setSigning(false)}
        onSubmit={async ({ signature }) => {
          await api(`/prod/orders/${order.id}/issues`, { method: 'POST', body: { barcode: barcode.trim(), qty, signature }, idempotencyKey: newIdempotencyKey() });
          setSigning(false);
          setBarcode('');
          setQty('');
          void message.success('Issued');
          await reload();
        }}
      />
      <ESignModal
        open={extra}
        title={`Extra issue: ${qty} of lot ${barcode} to ${order.batchNo}`}
        meaning="PERFORMED"
        summary="Beyond the lot plan, once the line's planned lots are fully issued. You sign that you weighed and dispensed it; the Production Manager authorises it here with their own password. FEFO and the lot's status and expiry still apply, and a checker verifies it."
        countersign="required"
        countersignBy="Production Manager"
        okText="Issue extra"
        onCancel={() => setExtra(false)}
        onSubmit={async ({ signature, countersign }) => {
          if (!extraLine) throw new Error('Choose the material line');
          if (extraReason.trim().length < 3) throw new Error('Give the reason for the extra issue');
          await api(`/prod/orders/${order.id}/extra-issues`, {
            method: 'POST',
            body: { materialId: extraLine, barcode: barcode.trim(), qty, reason: extraReason.trim(), ...(extraDeviation ? { deviationId: extraDeviation } : {}), signature, authorization: countersign },
            idempotencyKey: newIdempotencyKey(),
          });
          setExtra(false);
          setBarcode('');
          setQty('');
          void message.success('Extra issue posted');
          await reload();
        }}
      >
        <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
          <Select
            placeholder="Material line"
            value={extraLine}
            onChange={setExtraLine}
            style={{ width: '100%' }}
            aria-label="Material line"
            options={order.materials.map((m) => ({ value: m.id, label: `${m.lineNo}. ${m.itemCode} — ${m.itemName}` }))}
          />
          <Input.TextArea placeholder="Reason for the extra issue (spillage, rejected weighing …)" value={extraReason} onChange={(e) => setExtraReason(e.target.value)} maxLength={500} aria-label="Extra issue reason" />
          <Select
            allowClear
            placeholder="Deviation (needed above the extra-issue limit, default 5% of the line's plan)"
            value={extraDeviation}
            onChange={setExtraDeviation}
            loading={openDeviations.isLoading}
            style={{ width: '100%' }}
            aria-label="Deviation"
            options={(openDeviations.data ?? []).map((d) => ({ value: d.id, label: `${d.docNo} · ${d.category} · ${d.description.slice(0, 60)}` }))}
            notFoundContent="No OPEN deviation on this batch; QA or Production raises one in the deviation register"
          />
        </Space>
      </ESignModal>
      <ESignModal
        open={verifying !== null}
        title={verifying ? `Verify ${formatDecimal(verifying.qty)} ${verifying.uomCode} of lot ${verifying.lotNo}` : ''}
        meaning="REVIEWED"
        summary="You sign that you checked the weighing and the lot dispensed."
        okText="Verify"
        onCancel={() => setVerifying(null)}
        onSubmit={async ({ signature }) => {
          await api(`/prod/orders/${order.id}/issues/${verifying!.id}/verify`, { method: 'POST', body: { signature }, idempotencyKey: newIdempotencyKey() });
          setVerifying(null);
          await reload();
        }}
      />
      {returning && (
        <ReturnModal
          order={order}
          onClose={() => setReturning(false)}
          onDone={async () => {
            setReturning(false);
            await reload();
          }}
          onError={setError}
        />
      )}
    </Space>
  );
}

function ReturnModal({ order, onClose, onDone, onError }: { order: ProductionOrderDto; onClose(): void; onDone(): Promise<void>; onError(e: string): void }) {
  const [barcode, setBarcode] = useState('');
  const [qty, setQty] = useState('');
  const [locationId, setLocationId] = useState<string | undefined>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    try {
      await api(`/prod/orders/${order.id}/returns`, { method: 'POST', body: { barcode: barcode.trim(), qty, locationId, reason }, idempotencyKey: newIdempotencyKey() });
      await onDone();
    } catch (err) {
      setError(errorText(err));
      onError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={`Return material from ${order.batchNo}`} okText="Return" onOk={() => void save()} confirmLoading={busy} onCancel={onClose}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}
        <Input placeholder="Scan lot label" value={barcode} onChange={(e) => setBarcode(e.target.value)} aria-label="Lot barcode" />
        <Input placeholder="Quantity" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value.trim())} aria-label="Quantity" />
        <RefSelect path="/master/locations" value={locationId} onChange={(v) => setLocationId(v ?? undefined)} placeholder="Back to location" aria-label="Location" />
        <Input.TextArea placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} aria-label="Reason" />
      </Space>
    </Modal>
  );
}
