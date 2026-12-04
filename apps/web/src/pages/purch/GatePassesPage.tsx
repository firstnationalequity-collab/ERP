import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, Input, InputNumber, Modal, Space, Table } from 'antd';
import { Link, useSearchParams } from 'react-router-dom';
import type { CreateInwardGatePass, InwardGatePassDto, Page } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { formatDateTime } from '../../lib/format';

export function GatePassesPage() {
  const { can } = useAuth();
  const [params] = useSearchParams();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const overdue = params.get('overdue') === 'true';
  const query = useQuery({ queryKey: ['gate-passes', search, page, overdue],
    queryFn: () => api<Page<InwardGatePassDto>>(`/purch/igps?page=${page}&search=${encodeURIComponent(search)}${overdue ? '&overdue=true' : ''}`) });
  return <>
    <PageHeader title={overdue ? 'Overdue inward gate passes' : 'Inward gate passes'}
      extra={can('purch.igp.create') && <Button type="primary" onClick={() => setAdding(true)}>Record arrival</Button>} />
    <Input.Search aria-label="Gate pass number" placeholder="Gate pass number" onSearch={(value) => { setSearch(value); setPage(1); }}
      maxLength={80} style={{ maxWidth: 300, marginBottom: 12 }} />
    {query.isError && <Alert type="error" message={errorText(query.error)} />}
    <Table rowKey="id" size="small" loading={query.isFetching} dataSource={query.data?.items ?? []}
      pagination={{ current: page, total: query.data?.total, pageSize: 25, onChange: setPage, showSizeChanger: false }}
      columns={[
        { title: 'Gate pass', dataIndex: 'docNo' }, { title: 'PO', dataIndex: 'poDocNo' },
        { title: 'Vendor', dataIndex: 'vendorName' }, { title: 'Vehicle', dataIndex: 'vehicle' },
        { title: 'Driver', dataIndex: 'driver' }, { title: 'Challan', dataIndex: 'challanNo' },
        { title: 'Packages', dataIndex: 'packages' }, { title: 'Time in', render: (_, row) => formatDateTime(row.timeIn) },
        { title: 'GRN', render: (_, row) => row.grnId && can('purch.view') ? <Link to={`/purch/grns?id=${row.grnId}`}>Open GRN</Link> : row.grnId ? 'Recorded' : 'Awaiting GRN' },
      ]} />
    {adding && <GatePassForm onClose={() => setAdding(false)} />}
  </>;
}

function GatePassForm({ onClose }: { onClose(): void }) {
  const cache = useQueryClient();
  const [form] = Form.useForm<Omit<CreateInwardGatePass, 'poId'>>();
  const [po, setPo] = useState<{ id: string; docNo: string; vendorName: string }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function find(docNo: string) {
    setError('');
    setPo(undefined);
    try {
      setPo(await api(`/purch/igps/po?docNo=${encodeURIComponent(docNo.trim())}`));
    } catch (err) { setError(errorText(err)); }
  }
  return <Modal open title="Record an inward gate pass" onCancel={onClose} onOk={() => form.submit()}
    confirmLoading={busy} okButtonProps={{ disabled: !po }}>
    {error && <Alert type="error" showIcon message={error} />}
    <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
      <Input.Search aria-label="PO number" placeholder="Scan or enter PO number" enterButton="Find PO" onSearch={(value) => void find(value)} />
      {po && <span>{po.docNo} · {po.vendorName}</span>}
    </Space>
    <Form form={form} layout="vertical" onFinish={async (values) => {
      if (!po) return;
      setError('');
      setBusy(true);
      try {
        await api('/purch/igps', { method: 'POST', body: { ...values, poId: po.id } });
        await cache.invalidateQueries({ queryKey: ['gate-passes'] });
        onClose();
      } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
    }}>
      <Form.Item label="Vehicle" name="vehicle" rules={[{ required: true, whitespace: true }]}><Input maxLength={80} /></Form.Item>
      <Form.Item label="Driver" name="driver" rules={[{ required: true, whitespace: true }]}><Input maxLength={120} /></Form.Item>
      <Form.Item label="Delivery challan" name="challanNo" rules={[{ required: true, whitespace: true }]}><Input maxLength={60} /></Form.Item>
      <Form.Item label="Packages or containers" name="packages" rules={[{ required: true }]}><InputNumber min={1} step={1} precision={0} /></Form.Item>
    </Form>
  </Modal>;
}
