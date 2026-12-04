import { useState } from 'react';
import { Alert, App, Button, Descriptions, Form, Input, Modal, Space, Table } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CreateImportRecord, ImportMovement, type ImportRecordDto, type Page } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDecimal } from '../../lib/format';

const path = '/purch/imports';
const actions = {
  PLANNED: { action: 'sail', label: 'Record shipment', fields: [['billOfLading','Bill of lading'],['vessel','Vessel'],['etd','ETD','date'],['eta','ETA','date']] },
  IN_TRANSIT: { action: 'arrive', label: 'Record arrival', fields: [['arrivedOn','Arrival date','date']] },
  ARRIVED: { action: 'file-customs', label: 'Record customs filing', fields: [['gdNo','GD number'],['filedOn','Filed on','date'],['customsAgent','Customs agent']] },
  CUSTOMS_FILED: { action: 'clear-customs', label: 'Record clearance', fields: [['clearedOn','Cleared on','date']] },
} as const;

export function ImportRecordsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const cache = useQueryClient();
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [edit, setEdit] = useState<ImportRecordDto | 'new'>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm<Record<string,string>>();
  const poId = Form.useWatch('poId', form);
  const query = useQuery({ queryKey: ['imports', page, search], queryFn: () => api<Page<ImportRecordDto>>(
    `${path}?page=${page}&search=${encodeURIComponent(search)}`) });
  const active = edit && edit !== 'new' && edit.status !== 'CLEARED' ? actions[edit.status] : undefined;
  const start = (value: ImportRecordDto | 'new') => {
    setEdit(value); setError(''); form.resetFields();
  };
  return <>
    <PageHeader title="Import records" extra={can('purch.po.manage') && <Button type="primary" onClick={() => start('new')}>Record proforma</Button>} />
    <Input.Search aria-label="Find import record" placeholder="Import record, PO, proforma, B/L or GD" style={{ maxWidth: 420, marginBottom: 12 }}
      onSearch={(value) => { setSearch(value); setPage(1); }} />
    {query.isError && <Alert type="error" message={errorText(query.error)} />}
    <Table<ImportRecordDto> rowKey="id" size="small" loading={query.isFetching} dataSource={query.data?.items ?? []}
      pagination={{ current: page, total: query.data?.total, pageSize: 25, onChange: setPage, showSizeChanger: false }}
      expandable={{ expandedRowRender: (r) => <Descriptions size="small" column={3} items={[
        { key: 'bill', label: 'Bill of lading', children: r.billOfLading }, { key: 'vessel', label: 'Vessel', children: r.vessel },
        { key: 'dates', label: 'ETD / ETA', children: `${formatDate(r.etd)} / ${formatDate(r.eta)}` },
        { key: 'arrived', label: 'Arrived', children: formatDate(r.arrivedOn) },
        { key: 'agent', label: 'Customs agent', children: r.customsAgent },
        { key: 'gd', label: 'GD and filing', children: <Space>{r.gdNo}{formatDate(r.filedOn)}</Space> },
        { key: 'cleared', label: 'Cleared', children: formatDate(r.clearedOn) },
      ]} /> }}
      columns={[
        { title: 'Import record', dataIndex: 'docNo' }, { title: 'PO', dataIndex: 'poDocNo' }, { title: 'Proforma', dataIndex: 'proformaNo' },
        { title: 'Proforma date', render: (_, row) => formatDate(row.proformaDate) },
        { title: 'Amount', render: (_, row) => `${row.currency} ${formatDecimal(row.amount, 2)}` },
        { title: 'Status', render: (_, row) => <StatusTag status={row.status} /> },
        ...(can('purch.po.manage') ? [{ title: 'Action', render: (_: unknown, row: ImportRecordDto) =>
          row.status !== 'CLEARED' && <Button type="link" onClick={() => start(row)}>{actions[row.status].label}</Button> }] : []),
      ]} />
    {edit && <Modal open title={edit === 'new' ? 'Record proforma' : active?.label} onCancel={() => setEdit(undefined)}
      onOk={() => form.submit()} confirmLoading={busy}>
      {error && <Alert type="error" message={error} />}
      <Form form={form} layout="vertical" onFinish={async (values) => {
        setError('');
        setBusy(true);
        try {
          if (edit === 'new') await api(path, { method: 'POST', body: CreateImportRecord.parse(values) });
          else if (active) {
            const { action, ...body } = ImportMovement.parse({ ...values, action: active.action });
            await api(`${path}/${edit.id}/${action}`, { method: 'POST', body });
          }
          await cache.invalidateQueries({ queryKey: ['imports'] });
          setEdit(undefined);
          void message.success('Import record saved');
        } catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
      }}>
        {edit === 'new' ? <>
          <Form.Item name="poId" label="Import purchase order" rules={[{ required: true }]}>
            <RefSelect path="/purch/pos" value={poId} onChange={(value) => form.setFieldValue('poId', value)} />
          </Form.Item>
          <Form.Item name="proformaNo" label="Vendor proforma number" rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
          <Form.Item name="proformaDate" label="Proforma date" rules={[{ required: true }]}><Input type="date" /></Form.Item>
          <Form.Item name="amount" label="Amount in PO currency" rules={[{ required: true }]}><Input inputMode="decimal" /></Form.Item>
        </> : active?.fields.map(([name,label,type]) => <Form.Item key={name} name={name} label={label} rules={[{ required: true }]}>
          <Input type={type ?? 'text'} />
        </Form.Item>)}
      </Form>
    </Modal>}
  </>;
}
