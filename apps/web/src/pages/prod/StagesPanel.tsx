// Batch stages (M6 task 4; 0056): signed in routing order. Before a stage that needs it, Production clears the line
// and signs (PERFORMED); IPQA verifies (REVIEWED) or rejects (REJECTED) the clearance. The stage is signed (PERFORMED)
// on the verified line with its machine / labour hours and IPC notes. Owner 2026-12-01: no stage is signed while an
// issue of the batch waits for its dispensing checker. IPC checks (owner 2026-12-04, PRD-05; 0092): one result per check
// of the stage, flagged here against its limits; a result outside its limits needs an OPEN deviation of the batch.
import { useState } from 'react';
import { Alert, Button, Descriptions, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { scaled4, type BatchOpenDeviationDto, type BatchStageDto, type BatchStagesDto, type IpcCheckDto, type LineClearanceDto, type ProductionOrderDto } from '@albert/shared';
import { ipcCheckText } from '../master/FormulaStages';
import { api, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { formatDateTime, formatDecimal } from '../../lib/format';

interface LineRef {
  id: string;
  code: string;
  name: string;
}

type Pending =
  | { kind: 'clear'; stage: BatchStageDto; lineId: string; notes: string }
  | { kind: 'sign'; stage: BatchStageDto; lineId: string; machineHours: string; labourHours: string; ipcNotes: string; ipc: Record<string, string>; deviationId: string | undefined }
  | { kind: 'verify' | 'reject'; clearance: LineClearanceDto };

const NUMBER = /^-?\d{1,14}(\.\d{1,4})?$/;
/** Within the check's inclusive limits; null while the value is not a number yet (the server decides). */
function ipcWithin(c: IpcCheckDto, value: string | undefined): boolean | null {
  if (!value || !NUMBER.test(value)) return null;
  const v = scaled4(value);
  return (c.lowerLimit === null || v >= scaled4(c.lowerLimit)) && (c.upperLimit === null || v <= scaled4(c.upperLimit));
}

export function StagesPanel({ order }: { order: ProductionOrderDto }) {
  const { can, user } = useAuth();
  const qc = useQueryClient();
  const key = ['prod', 'orders', order.id, 'stages'];
  const data = useQuery({ queryKey: key, queryFn: () => api<BatchStagesDto>(`/prod/orders/${order.id}/stages`) });
  const lines = useQuery({ queryKey: ['prod', 'production-lines'], queryFn: () => api<LineRef[]>('/prod/production-lines') });
  const [form, setForm] = useState<Pending | null>(null);
  const [signing, setSigning] = useState<Pending | null>(null);
  const signForm = form?.kind === 'sign' ? form : null;
  const outside = signForm ? signForm.stage.ipcChecks.filter((c) => ipcWithin(c, signForm.ipc[c.id]) === false) : [];
  const openDeviations = useQuery({
    queryKey: ['prod', 'orders', order.id, 'open-deviations'],
    enabled: outside.length > 0,
    queryFn: () => api<BatchOpenDeviationDto[]>(`/prod/orders/${order.id}/open-deviations`),
  });
  const stages = data.data?.stages ?? [];
  const next = stages.find((s) => s.status === 'PENDING');
  const open = (s: BatchStageDto) => s.clearances.find((c) => c.status !== 'REJECTED');
  const verifiedLine = (s: BatchStageDto) => s.clearances.find((c) => c.status === 'VERIFIED')?.productionLineId;
  const canSign = can('prod.stage.sign');
  const lineOptions = (lines.data ?? []).map((l) => ({ value: l.id, label: `${l.code} — ${l.name}` }));

  const submit = async (p: Pending, signature: unknown) => {
    const base = `/prod/orders/${order.id}`;
    const opts = { method: 'POST' as const, idempotencyKey: newIdempotencyKey() };
    if (p.kind === 'clear') await api(`${base}/stages/${p.stage.id}/clearances`, { ...opts, body: { productionLineId: p.lineId, notes: p.notes.trim() || null, signature } });
    if (p.kind === 'sign') {
      await api(`${base}/stages/${p.stage.id}/sign`, {
        ...opts,
        body: {
          productionLineId: p.lineId,
          machineHours: p.machineHours,
          labourHours: p.labourHours,
          ipcNotes: p.ipcNotes.trim() || null,
          ipcResults: p.stage.ipcChecks.map((c) => ({ checkId: c.id, value: p.ipc[c.id] ?? '' })),
          deviationId: p.stage.ipcChecks.some((c) => ipcWithin(c, p.ipc[c.id]) === false) ? (p.deviationId ?? null) : null,
          signature,
        },
      });
    }
    if (p.kind === 'verify' || p.kind === 'reject') await api(`${base}/clearances/${p.clearance.id}/${p.kind}`, { ...opts, body: { signature } });
    setSigning(null);
    await qc.invalidateQueries({ queryKey: key });
  };

  const actions = (s: BatchStageDto) => {
    if (s.status === 'SIGNED' || s.id !== next?.id || !canSign) return null;
    const c = open(s);
    return (
      <Space wrap>
        {s.lineClearanceRequired && !c && (order.status === 'RELEASED' || order.status === 'IN_PROCESS') && (
          <Button size="small" onClick={() => setForm({ kind: 'clear', stage: s, lineId: '', notes: '' })}>Clear line</Button>
        )}
        {order.status === 'IN_PROCESS' && (!s.lineClearanceRequired || c?.status === 'VERIFIED') && (
          <Button size="small" type="primary" onClick={() => setForm({ kind: 'sign', stage: s, lineId: verifiedLine(s) ?? '', machineHours: '', labourHours: '', ipcNotes: '', ipc: {}, deviationId: undefined })}>
            Sign stage
          </Button>
        )}
      </Space>
    );
  };

  const clearanceCell = (s: BatchStageDto) => {
    if (!s.lineClearanceRequired) return <Typography.Text type="secondary">Not required</Typography.Text>;
    if (s.clearances.length === 0) return <Tag>Not cleared</Tag>;
    return (
      <Space direction="vertical" size={2}>
        {s.clearances.map((c) => (
          <Space key={c.id} wrap size={4}>
            <Tag color={c.status === 'VERIFIED' ? 'green' : c.status === 'REJECTED' ? 'red' : 'orange'}>{`${c.productionLineCode} ${c.status}`}</Tag>
            <Typography.Text type="secondary">{`by ${c.clearedByName ?? c.clearedBy}${c.checkedBy ? `, checked by ${c.checkedByName ?? c.checkedBy}` : ''}`}</Typography.Text>
            {c.rejectReason && <Typography.Text type="danger">{c.rejectReason}</Typography.Text>}
            {c.status === 'CLEARED' && can('qa.line_clearance.verify') && user?.id !== c.clearedBy && (
              <>
                <Button size="small" onClick={() => setSigning({ kind: 'verify', clearance: c })}>Verify</Button>
                <Button size="small" danger onClick={() => setSigning({ kind: 'reject', clearance: c })}>Reject</Button>
              </>
            )}
          </Space>
        ))}
      </Space>
    );
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>Stages</Typography.Title>
      {(data.data?.unverifiedIssues ?? 0) > 0 && (
        <Alert type="warning" showIcon message={`${data.data!.unverifiedIssues} material issue(s) wait for the dispensing checker; no stage can be signed until they are verified.`} />
      )}
      <Table<BatchStageDto>
        size="small"
        rowKey="id"
        pagination={false}
        loading={data.isLoading}
        dataSource={stages}
        locale={{ emptyText: 'No stages: the batch is not released yet' }}
        expandable={{
          rowExpandable: (s) => Boolean(s.instructions || s.ipcNotes || s.ipcChecks.length > 0),
          expandedRowRender: (s) => (
            <Descriptions size="small" column={1}>
              {s.instructions && <Descriptions.Item label="Instructions">{s.instructions}</Descriptions.Item>}
              {s.ipcNotes && <Descriptions.Item label="IPC notes">{s.ipcNotes}</Descriptions.Item>}
              {s.ipcChecks.length > 0 && (
                <Descriptions.Item label="IPC checks">
                  <Space direction="vertical" size={0}>
                    {s.ipcChecks.map((c) => {
                      const r = s.ipcResults.find((x) => x.checkId === c.id);
                      return (
                        <span key={c.id}>
                          {ipcCheckText(c)}
                          {r && <Tag color={r.withinLimits ? 'green' : 'red'} style={{ marginLeft: 6 }}>{`${formatDecimal(r.value, 4)}${r.withinLimits ? '' : ' — out of limits'}`}</Tag>}
                        </span>
                      );
                    })}
                    {s.ipcDeviationDocNo && <Typography.Text type="secondary">{`Deviation ${s.ipcDeviationDocNo}`}</Typography.Text>}
                  </Space>
                </Descriptions.Item>
              )}
            </Descriptions>
          ),
        }}
        columns={[
          { title: '#', dataIndex: 'stageNo', width: 40 },
          {
            title: 'Stage',
            render: (_, s) => (
              <>
                {s.name}
                {(s.ipcRequired || s.ipcChecks.length > 0) && <Tag style={{ marginLeft: 6 }}>IPC</Tag>}
                {s.ipcResults.some((r) => !r.withinLimits) && <Tag color="red">IPC out of limits</Tag>}
              </>
            ),
          },
          { title: 'Line clearance', render: (_, s) => clearanceCell(s) },
          {
            title: 'Signed',
            render: (_, s) =>
              s.status === 'SIGNED' ? (
                <Space direction="vertical" size={0}>
                  <Tag color="green">{`${s.signedByName ?? s.signedBy} · ${formatDateTime(s.signedAt!)}`}</Tag>
                  <Typography.Text type="secondary">{`${s.productionLineCode}: machine ${formatDecimal(s.machineHours!, 2)} h, labour ${formatDecimal(s.labourHours!, 2)} h`}</Typography.Text>
                </Space>
              ) : (
                actions(s) ?? <Tag>Pending</Tag>
              ),
          },
        ]}
      />
      {(data.data?.resourceHours.length ?? 0) > 0 && (
        <Typography.Text type="secondary">
          Resource hours: {data.data!.resourceHours.map((r) => `${r.productionLineCode} machine ${formatDecimal(r.machineHours, 2)} h / labour ${formatDecimal(r.labourHours, 2)} h`).join('; ')}
        </Typography.Text>
      )}
      {form && (form.kind === 'clear' || form.kind === 'sign') && (
        <Modal
          open
          title={`${form.kind === 'clear' ? 'Clear the line for' : 'Sign'} stage ${form.stage.stageNo} — ${form.stage.name}`}
          okText="Continue to e-signature"
          okButtonProps={{
            disabled:
              !form.lineId ||
              (form.kind === 'sign' &&
                (!form.machineHours ||
                  !form.labourHours ||
                  (form.stage.ipcRequired && !form.ipcNotes.trim()) ||
                  form.stage.ipcChecks.some((c) => ipcWithin(c, form.ipc[c.id]) === null) ||
                  (outside.length > 0 && !form.deviationId))),
          }}
          onCancel={() => setForm(null)}
          onOk={() => {
            setSigning(form);
            setForm(null);
          }}
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <Select
              style={{ width: '100%' }}
              placeholder="Production line"
              aria-label="Production line"
              options={lineOptions}
              value={form.lineId || undefined}
              disabled={form.kind === 'sign' && form.stage.lineClearanceRequired}
              onChange={(v: string) => setForm({ ...form, lineId: v })}
            />
            {form.kind === 'clear' && (
              <Input.TextArea placeholder="What was checked (previous product, documents, labels, cleaning)" maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} aria-label="Notes" />
            )}
            {form.kind === 'sign' && (
              <>
                <Input addonBefore="Machine hours" inputMode="decimal" value={form.machineHours} onChange={(e) => setForm({ ...form, machineHours: e.target.value.trim() })} aria-label="Machine hours" />
                <Input addonBefore="Labour hours" inputMode="decimal" value={form.labourHours} onChange={(e) => setForm({ ...form, labourHours: e.target.value.trim() })} aria-label="Labour hours" />
                <Input.TextArea
                  placeholder={form.stage.ipcRequired ? 'IPC notes (required)' : 'IPC notes'}
                  maxLength={4000}
                  value={form.ipcNotes}
                  onChange={(e) => setForm({ ...form, ipcNotes: e.target.value })}
                  aria-label="IPC notes"
                />
                {form.stage.ipcChecks.map((c) => {
                  const within = ipcWithin(c, form.ipc[c.id]);
                  return (
                    <Input
                      key={c.id}
                      addonBefore={ipcCheckText(c)}
                      inputMode="decimal"
                      status={within === false ? 'error' : undefined}
                      suffix={within === false ? <Typography.Text type="danger">Out of limits</Typography.Text> : within ? <Typography.Text type="success">Within</Typography.Text> : undefined}
                      value={form.ipc[c.id] ?? ''}
                      onChange={(e) => setForm({ ...form, ipc: { ...form.ipc, [c.id]: e.target.value.trim() } })}
                      aria-label={`IPC result ${c.name}`}
                    />
                  );
                })}
                {outside.length > 0 && (
                  <>
                    <Alert type="error" showIcon message={`${outside.map((c) => c.name).join(', ')} outside the limits: name an open deviation of this batch (raise one in QA → Deviations).`} />
                    <Select
                      style={{ width: '100%' }}
                      placeholder="Open deviation of the batch"
                      aria-label="Deviation"
                      loading={openDeviations.isLoading}
                      value={form.deviationId}
                      options={(openDeviations.data ?? []).map((d) => ({ value: d.id, label: `${d.docNo} — ${d.description}` }))}
                      onChange={(v: string) => setForm({ ...form, deviationId: v })}
                    />
                  </>
                )}
              </>
            )}
          </Space>
        </Modal>
      )}
      <ESignModal
        open={signing !== null}
        title={
          signing?.kind === 'clear'
            ? `Line clearance for stage ${signing.stage.stageNo}`
            : signing?.kind === 'sign'
              ? `Sign stage ${signing.stage.stageNo} — ${signing.stage.name}`
              : signing
                ? `${signing.kind === 'verify' ? 'Verify' : 'Reject'} line clearance of ${signing.clearance.productionLineCode}`
                : ''
        }
        meaning={signing?.kind === 'verify' ? 'REVIEWED' : signing?.kind === 'reject' ? 'REJECTED' : 'PERFORMED'}
        summary={
          signing?.kind === 'clear'
            ? 'You sign that the line is clear of the previous product, its documents and labels, and is clean. IPQA verifies it.'
            : signing?.kind === 'sign'
              ? 'You sign that this stage was carried out as instructed, with the hours and IPC results entered.'
              : signing?.kind === 'reject'
                ? 'The reason is recorded; the line is cleared again before the stage.'
                : 'You sign that you checked the line clearance on the floor.'
        }
        okText={signing?.kind === 'reject' ? 'Reject' : 'Sign'}
        onCancel={() => setSigning(null)}
        onSubmit={async ({ signature }) => submit(signing!, signature)}
      />
    </Space>
  );
}
