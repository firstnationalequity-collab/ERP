// Dispensing (M6 task 3; 0055): the Storekeeper scans a planned lot, enters the weighed quantity and signs (PERFORMED);
// a different person verifies the weighing (REVIEWED). Unused material goes back with a reason. The lot plan decides
// what may be issued (FEFO within a line, never more than planned).
import { useState } from 'react';
import { FinancialImpact } from '../../components/FinancialImpact';
import { Alert, App, Button, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { MaterialIssueDto, ProductionOrderDto } from '@albert/shared';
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
          { title: 'Material', render: (_, i) => `${i.itemCode} — ${i.itemName}` },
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
