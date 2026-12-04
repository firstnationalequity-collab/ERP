import { useState } from 'react';
import { Alert, Button, Input, Select, Space, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { SettingDto, SettingGroup, SettingType } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';

const groups: Record<SettingGroup, string> = { SYSTEM: 'System', FINANCE: 'Finance', QUALITY: 'QA / QC', PRODUCTION: 'Production' };
const types: Record<SettingType, string> = { NUMBER: 'Number', PERCENT: 'Percent', DAYS: 'Days', PKR: 'PKR', BOOLEAN: 'Boolean', TEXT: 'Text' };
const key = ['core', 'settings'];

function rawValue(setting: SettingDto): string {
  if (setting.input === 'OPTIONAL_AMOUNT') {
    return setting.value && typeof setting.value === 'object' && 'amount' in setting.value ? String(setting.value.amount) : '';
  }
  return String(setting.value);
}

export function AppSettingsPage() {
  const [editing, setEditing] = useState<SettingDto>();
  const client = useQueryClient();
  const settings = useQuery({ queryKey: key, queryFn: () => api<SettingDto[]>('/core/settings') });
  return <>
    <PageHeader title="Settings" />
    {settings.isError && <Alert type="error" message={errorText(settings.error)} />}
    <Table<SettingDto> rowKey="key" loading={settings.isFetching} dataSource={settings.data} pagination={false}
      scroll={{ x: 'max-content' }} columns={[
        { title: 'Group', render: (_, row) => groups[row.group],
          filters: Object.entries(groups).map(([value, text]) => ({ text, value })), onFilter: (value, row) => row.group === value },
        { title: 'Setting', dataIndex: 'key' },
        { title: 'Current value', render: (_, row) => <Space>{rawValue(row) || (row.input === 'OPTIONAL_AMOUNT' ? 'Unconfigured' : 'Empty')}
          {row.isDefault && <Tag>Default</Tag>}</Space> },
        { title: 'Type', render: (_, row) => types[row.type] },
        { title: 'Description', dataIndex: 'description' },
        { title: 'Action', render: (_, row) => <Button onClick={() => setEditing(row)}>Edit</Button> },
      ]} />
    {editing && <EditSetting setting={editing} close={() => setEditing(undefined)} refresh={() => client.invalidateQueries({ queryKey: key })} />}
  </>;
}

function EditSetting({ setting, close, refresh }: { setting: SettingDto; close(): void; refresh(): Promise<void> }) {
  const [input, setInput] = useState(() => rawValue(setting));
  return <ESignModal open title={`Edit ${setting.key}`} meaning="APPROVED" ownSignature={false}
    countersign={setting.requiresCountersign ? 'required' : 'none'} countersignNote="A different QA Manager must countersign this change."
    onCancel={close} onSubmit={async ({ reason, countersign }) => {
      const numeric = setting.input === 'NUMBER';
      if (numeric && (input.trim() === '' || !Number.isFinite(Number(input)))) throw new Error('Enter a valid number.');
      let value: unknown = input;
      if (numeric) value = Number(input);
      if (setting.input === 'BOOLEAN') value = input === 'true';
      if (setting.input === 'OPTIONAL_AMOUNT') value = input.trim() ? { amount: input.trim() } : null;
      await api(`/core/settings/${setting.key}`, { method: 'PUT', body: { value, reason, countersign } });
      await refresh();
      close();
    }}>
    <label>New value ({types[setting.type]})
      {setting.input === 'BOOLEAN'
        ? <Select value={input} onChange={setInput} options={[{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }]} />
        : setting.type === 'TEXT'
          ? <Input.TextArea value={input} onChange={(event) => setInput(event.target.value)} autoSize />
          : <Input value={input} inputMode="decimal" onChange={(event) => setInput(event.target.value)} />}
    </label>
  </ESignModal>;
}
