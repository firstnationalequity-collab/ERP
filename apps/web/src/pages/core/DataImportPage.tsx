import { useState } from 'react';
import { Alert, Button, Select, Space, Table, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MAX_IMPORT_BYTES, importCatalog, type DataImportKind, type ImportCheckDto, type ImportRunDto } from '@albert/shared';
import { api, apiBlob, errorText } from '../../api/client';
import { PageHeader } from '../../components/PageHeader';
import { formatDateTime } from '../../lib/format';

interface ImportOption { kind: DataImportKind; label: string; canImport: boolean }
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
  const base = `/core/data-import/${selected.kind}`;
  async function perform(action: 'template' | 'dry-run' | 'import') {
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
          await api(`${base}/import`, { method: 'POST', body: { ...body, checkId: check?.checkId } });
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
    {selected.canImport && <Space wrap>
      <input type="file" accept=".xlsx" aria-label="Excel workbook" disabled={busy}
        onChange={(event) => { setFile(event.target.files?.[0]); setCheck(undefined); setError(''); setSuccess(''); }} />
      <Button disabled={busy || !file} onClick={() => void perform('dry-run')}>Dry run</Button>
      <Button type="primary" disabled={busy || !check?.checkId || !file} onClick={() => void perform('import')}>Import</Button>
    </Space>}
    {error && <Alert type="error" message={error} />}
    {success && <Alert type="success" message={success} />}
    {check?.checkId && <Alert type="success" message={`Dry run passed for ${check.rowCount} rows. Ready to import.`} />}
    {!!check?.errors.length && <Table rowKey="row" size="small" dataSource={check.errors} columns={[
      { title: 'Excel row', dataIndex: 'row' }, { title: 'Code', dataIndex: 'code' }, { title: 'Problem', dataIndex: 'message' },
    ]} />}
  </Space>;
}
