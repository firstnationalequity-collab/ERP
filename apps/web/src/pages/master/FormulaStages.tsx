// Routing of a formula version (M6 task 4; 0056): the stages every batch of this version signs, in order. Edited
// with the lines while the version is DRAFT and approved with it by QA. A batch is released only with stages.
import { useState } from 'react';
import { Alert, App, Button, Checkbox, Input, Modal, Table, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { SetFormulaStagesRequest, type FormulaDto, type FormulaStageDto } from '@albert/shared';
import { api, errorText } from '../../api/client';

export function FormulaStagesTable({ stages }: { stages: FormulaStageDto[] }) {
  return (
    <Table<FormulaStageDto>
      size="small"
      rowKey="id"
      pagination={false}
      dataSource={stages}
      locale={{ emptyText: 'No stages yet: a batch of this version cannot be released' }}
      columns={[
        { title: '#', dataIndex: 'stageNo', width: 40 },
        { title: 'Stage', dataIndex: 'name' },
        { title: 'Instructions', render: (_, s) => s.instructions ?? '' },
        { title: 'Line clearance', width: 120, render: (_, s) => (s.lineClearanceRequired ? 'Required' : '—') },
        { title: 'IPC notes', width: 100, render: (_, s) => (s.ipcRequired ? 'Required' : '—') },
      ]}
    />
  );
}

interface EditStage {
  key: number;
  name: string;
  instructions: string;
  lineClearanceRequired: boolean;
  ipcRequired: boolean;
}

export function StagesEditor({ formula, onClose, onSaved }: { formula: FormulaDto; onClose(): void; onSaved(): Promise<void> }) {
  const { message } = App.useApp();
  const [stages, setStages] = useState<EditStage[]>(() =>
    (formula.stages ?? []).map((s, i) => ({ key: i, name: s.name, instructions: s.instructions ?? '', lineClearanceRequired: s.lineClearanceRequired, ipcRequired: s.ipcRequired })),
  );
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const update = (key: number, patch: Partial<EditStage>) => setStages((cur) => cur.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const move = (index: number, by: -1 | 1) =>
    setStages((cur) => {
      const next = [...cur];
      const [s] = next.splice(index, 1);
      next.splice(index + by, 0, s!);
      return next;
    });

  const save = async () => {
    const body = { stages: stages.map(({ key: _k, instructions, ...s }) => ({ ...s, instructions: instructions.trim() || null })) };
    const parsed = SetFormulaStagesRequest.safeParse(body);
    if (!parsed.success) {
      setErrors(parsed.error.issues.map((i) => `Stage ${typeof i.path[1] === 'number' ? i.path[1] + 1 : ''}: ${i.message}`));
      return;
    }
    setBusy(true);
    setErrors([]);
    try {
      await api(`/master/formulas/${formula.id}/stages`, { method: 'PUT', body: parsed.data });
      void message.success('Stages saved');
      await onSaved();
      onClose();
    } catch (err) {
      setErrors([errorText(err)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={`Stages of ${formula.productItemCode} v${formula.version}`} width={1000} okText="Save stages" onOk={() => void save()} confirmLoading={busy} onCancel={onClose} maskClosable={false}>
      <Typography.Paragraph type="secondary">
        Stages are signed in this order on every batch. A stage with line clearance needs the line cleared by Production and verified by IPQA before it is signed.
      </Typography.Paragraph>
      {errors.length > 0 && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={errors.map((e, i) => <div key={i}>{e}</div>)} />}
      <Table<EditStage>
        size="small"
        rowKey="key"
        pagination={false}
        dataSource={stages}
        columns={[
          { title: '#', width: 40, render: (_, _s, i) => i + 1 },
          { title: 'Stage', width: 200, render: (_, s) => <Input value={s.name} maxLength={100} onChange={(e) => update(s.key, { name: e.target.value })} aria-label="Stage name" /> },
          {
            title: 'Instructions',
            render: (_, s) => <Input.TextArea autoSize value={s.instructions} maxLength={2000} onChange={(e) => update(s.key, { instructions: e.target.value })} aria-label="Instructions" />,
          },
          {
            title: 'Line clearance',
            width: 110,
            render: (_, s) => <Checkbox checked={s.lineClearanceRequired} onChange={(e) => update(s.key, { lineClearanceRequired: e.target.checked })} aria-label="Line clearance required" />,
          },
          { title: 'IPC notes', width: 90, render: (_, s) => <Checkbox checked={s.ipcRequired} onChange={(e) => update(s.key, { ipcRequired: e.target.checked })} aria-label="IPC notes required" /> },
          {
            title: '',
            width: 120,
            render: (_, s, i) => (
              <>
                <Button type="text" aria-label="Move up" icon={<ArrowUpOutlined />} disabled={i === 0} onClick={() => move(i, -1)} />
                <Button type="text" aria-label="Move down" icon={<ArrowDownOutlined />} disabled={i === stages.length - 1} onClick={() => move(i, 1)} />
                <Button type="text" danger aria-label="Remove stage" icon={<DeleteOutlined />} onClick={() => setStages((cur) => cur.filter((x) => x.key !== s.key))} />
              </>
            ),
          },
        ]}
      />
      <Button
        icon={<PlusOutlined />}
        style={{ marginTop: 8 }}
        onClick={() => setStages((cur) => [...cur, { key: Math.max(0, ...cur.map((s) => s.key)) + 1, name: '', instructions: '', lineClearanceRequired: true, ipcRequired: false }])}
      >
        Add stage
      </Button>
    </Modal>
  );
}
