import { useState } from 'react';
import { Alert, Button, Checkbox, Form, Input, Modal, Select, Space, Table, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MAX_IMPORT_BYTES, importCatalog, type DataImportKind, type ImportCheckDto, type ImportRunDto, type OpeningStockAuthorization, type WitnessSignRequest } from '@albert/shared';
import { api, apiBlob, errorText } from '../../api/client';
import { PageHeader } from '../../components/PageHeader';
import { AttachmentsPanel } from '../../components/Attachments';
import { formatDateTime } from '../../lib/format';

interface ImportOption { kind: DataImportKind; label: string; canImport: boolean; evidenceCompanyId?: string }
const key = ['core', 'data-import'];

export function DataImportPage() {
  const client = useQueryClient();
  const types = useQuery({ queryKey: [...key, 'types'], queryFn: () => api<ImportOption[]>('/core/data-import') });
  const log = useQuery({ queryKey: [...key, 'log'], queryFn: () => api<ImportRunDto[]>('/core/data-import/log') });
  const [kind, setKind] = useState<DataImportKind>();
  const selected = types.data?.find((entry) => entry.kind === kind);
  return <>
    <PageHeader title="Data import" />
    {types.isError && <Alert type="error" message={errorText(types.error)} />}
    <Space wrap style={{ marginBottom: 16 }}>
      <Select<DataImportKind> value={kind} onChange={setKind} aria-label="Import type" style={{ width: 280 }}
        placeholder="Choose a data template" options={(types.data ?? []).map(({ kind, label }) => ({ value: kind, label }))} />
    </Space>
    {selected && <ImportForm key={selected.kind} selected={selected} refresh={() => client.invalidateQueries({ queryKey: [...key, 'log'] })} />}
    <Typography.Title level={4}>Import log</Typography.Title>
    {log.isError && <Alert type="error" message={errorText(log.error)} />}
    <Table rowKey="id" dataSource={log.data} loading={log.isFetching} size="small" scroll={{ x: 'max-content' }}
      columns={[
        { title: 'File', dataIndex: 'fileName' },
        { title: 'Template', render: (_, row) => importCatalog[row.kind]?.label ?? row.kind },
        { title: 'Rows', dataIndex: 'rowCount' },
        { title: 'Imported by', dataIndex: 'createdByName' },
        { title: 'Imported at', render: (_, row) => formatDateTime(row.createdAt) },
        { title: 'SHA-256', dataIndex: 'sha256' },
      ]} />
  </>;
}

async function encodeFile(file: File) {
  if (file.size > MAX_IMPORT_BYTES) throw new Error('Choose an Excel file up to 500 KB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    text += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return btoa(text);
}

function ImportForm({ selected, refresh }: { selected: ImportOption; refresh(): Promise<void> }) {
  const [file, setFile] = useState<File>();
  const [check, setCheck] = useState<ImportCheckDto>();
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);
  const base = `/core/data-import/${selected.kind}`;
  async function perform(action: 'template' | 'dry-run' | 'import', authorization?: OpeningStockAuthorization) {
    setBusy(true);
    setError('');
    setSuccess('');
    try {
      if (action === 'template') {
        const url = URL.createObjectURL(await apiBlob(`${base}/template`));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${selected.kind.toLowerCase()}.xlsx`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else if (file) {
        const body = { fileName: file.name, file: await encodeFile(file) };
        if (action === 'dry-run') setCheck(await api<ImportCheckDto>(`${base}/dry-run`, { method: 'POST', body }));
        else {
          await api(`${base}/import`, { method: 'POST', body: { ...body, checkId: check?.checkId, authorization },
            idempotencyKey: selected.kind.startsWith('OPENING_') ? crypto.randomUUID() : undefined });
          setSuccess(`Imported ${check?.rowCount} rows.`);
          setCheck(undefined);
          await refresh();
        }
      }
    } catch (err) {
      setError(errorText(err));
      if (action !== 'template') setCheck(undefined);
    } finally { setBusy(false); }
  }
  return <Space direction="vertical" size="middle" style={{ display: 'flex', marginBottom: 16 }}>
    <Button disabled={busy} onClick={() => void perform('template')}>Download template</Button>
    {selected.evidenceCompanyId && <section aria-label="Legacy disposition evidence">
      <Typography.Title level={5}>Legacy disposition evidence</Typography.Title>
      <AttachmentsPanel recordTable="core.companies" recordId={selected.evidenceCompanyId} canUpload showIds />
    </section>}
    {selected.canImport && <Space wrap>
      <input type="file" accept=".xlsx" aria-label="Excel workbook" disabled={busy}
        onChange={(event) => { setFile(event.target.files?.[0]); setCheck(undefined); setError(''); setSuccess(''); }} />
      <Button disabled={busy || !file} onClick={() => void perform('dry-run')}>Dry run</Button>
      <Button type="primary" disabled={busy || !check?.checkId || !file}
        onClick={() => selected.kind === 'OPENING_STOCK' ? setSigning(true) : void perform('import')}>Import</Button>
    </Space>}
    {signing && <OpeningStockSignatures busy={busy} onCancel={() => setSigning(false)} onSubmit={async (authorization) => {
      await perform('import', authorization);
      setSigning(false);
    }} />}
    {error && <Alert type="error" message={error} />}
    {success && <Alert type="success" message={success} />}
    {check?.checkId && <Alert type="success" message={`Dry run passed for ${check.rowCount} rows. Ready to import.`} />}
    {!!check?.errors.length && <Table rowKey="row" size="small" dataSource={check.errors} columns={[
      { title: 'Excel row', dataIndex: 'row' }, { title: 'Code', dataIndex: 'code' }, { title: 'Problem', dataIndex: 'message' },
    ]} />}
  </Space>;
}

type SignerFields = Omit<WitnessSignRequest, 'meaning'>;
type OpeningSigners = { finance: SignerFields; qc?: SignerFields; qa?: SignerFields };

function OpeningStockSignatures({ busy, onCancel, onSubmit }: {
  busy: boolean; onCancel(): void; onSubmit(input: OpeningStockAuthorization): Promise<void>;
}) {
  const [form] = Form.useForm<OpeningSigners>();
  const [qc, setQc] = useState(false);
  const [qa, setQa] = useState(false);
  const sign = (fields: SignerFields): WitnessSignRequest => ({ ...fields, meaning: 'APPROVED' });
  return <Modal open title="Authorize opening stock" okText="Sign and import" onCancel={busy ? undefined : onCancel}
    confirmLoading={busy} onOk={() => form.submit()} maskClosable={false}>
    <Form form={form} layout="vertical" onFinish={(values) => void onSubmit({ finance: sign(values.finance),
      qc: qc && values.qc ? sign(values.qc) : undefined, qa: qa && values.qa ? sign(values.qa) : undefined })}>
      <OpeningSigner role="finance" label="Finance Manager" />
      <Space wrap>
        <Checkbox checked={qc} onChange={(event) => setQc(event.target.checked)}>QC approval for APPROVED lots</Checkbox>
        <Checkbox checked={qa} onChange={(event) => setQa(event.target.checked)}>QA approval for HOLD or RELEASED lots</Checkbox>
      </Space>
      {qc && <OpeningSigner role="qc" label="QC Manager" />}
      {qa && <OpeningSigner role="qa" label="QA Manager" />}
    </Form>
  </Modal>;
}

function OpeningSigner({ role, label }: { role: keyof OpeningSigners; label: string }) {
  return <fieldset style={{ border: 0, padding: 0, marginTop: 12 }}>
    <legend>{label} · APPROVED</legend>
    <Form.Item name={[role, 'username']} label="Username" rules={[{ required: true }]}><Input autoComplete="off" /></Form.Item>
    <Form.Item name={[role, 'password']} label="Password" rules={[{ required: true }]}><Input.Password autoComplete="off" /></Form.Item>
    <Form.Item name={[role, 'reason']} label="Reason" rules={[{ required: true, min: 3, max: 500 }]}><Input.TextArea rows={2} /></Form.Item>
  </fieldset>;
}
