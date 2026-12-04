import { useState } from 'react';
import { Alert, Button, Form, Input, Modal, Space } from 'antd';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { CreateEnquiry, EnquiryStatus, type EnquiryDto } from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';

const queryKey = ['sales', 'enquiries'];
export function EnquiriesPage() {
  const { can } = useAuth();
  const query = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [cancelling, setCancelling] = useState<EnquiryDto>();
  const refresh = () => query.invalidateQueries({ queryKey });
  const manage = can('sales.quotation.manage');
  return <>
    <PageHeader title="Customer enquiries" extra={manage && <Button type="primary" onClick={() => setCreating(true)}>New enquiry</Button>} />
    <DataTable<EnquiryDto> title="Customer enquiries" path="/sales/enquiries" queryKey={queryKey} filters={[statusFilter(EnquiryStatus)]}
      searchPlaceholder="Enquiry number, customer or product" columns={[
        { key: 'docNo', title: 'Enquiry', render: (row) => row.docNo },
        { key: 'customer', title: 'Customer', render: (row) => row.customerName },
        { key: 'product', title: 'Product', render: (row) => row.productName },
        { key: 'strength', title: 'Strength', render: (row) => row.strength },
        { key: 'pack', title: 'Pack', render: (row) => row.pack },
        { key: 'qty', title: 'Quantity', render: (row) => row.qty },
        { key: 'status', title: 'Status', render: (row) => <StatusTag status={row.status} /> },
        { key: 'actions', title: 'Actions', render: (row) => row.quotationId
          ? <Link to={`/sales/quotations?quotation=${row.quotationId}`}>View quotation</Link>
          : manage && row.status === 'OPEN' && <Space>
            <Link to={`/sales/quotations?enquiry=${row.id}`}>Create quotation</Link>
            <Button type="link" onClick={() => setCancelling(row)}>Cancel enquiry</Button>
          </Space> },
      ]} />
    {creating && <NewEnquiry close={() => setCreating(false)} refresh={refresh} />}
    {cancelling && <ReasonModal open title={`Cancel ${cancelling.docNo}`} onCancel={() => setCancelling(undefined)}
      reasonRequired onSubmit={async (reason) => {
        await api(`/sales/enquiries/${cancelling.id}/cancel`, { method: 'POST', body: { reason: reason ?? '' } });
        await refresh();
        setCancelling(undefined);
      }} />}
  </>;
}

function NewEnquiry({ close, refresh }: { close(): void; refresh(): Promise<void> }) {
  const [form] = Form.useForm<CreateEnquiry>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function save(values: CreateEnquiry) {
    const parsed = CreateEnquiry.safeParse(values);
    if (!parsed.success) return setError(parsed.error.issues.map((issue) => issue.message).join('. '));
    setSaving(true);
    try {
      await api('/sales/enquiries', { method: 'POST', body: parsed.data });
      await refresh();
      close();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }
  return <Modal open title="New customer enquiry" onCancel={close} onOk={() => form.submit()} confirmLoading={saving}>
    {error && <Alert message={error} type="error" />}
    <Form form={form} onFinish={(values) => void save(values)} layout="vertical">
      <Form.Item name="customerId" label="Customer" rules={[{ required: true }]}><RefSelect path="/master/customers" params={{ status: 'ACTIVE' }} onChange={() => undefined} /></Form.Item>
      <Form.Item name="itemId" label="Product" rules={[{ required: true }]}><RefSelect path="/master/items" params={{ status: 'ACTIVE', type: 'FG' }} onChange={() => undefined} /></Form.Item>
      <Form.Item name="uomId" label="Unit" rules={[{ required: true }]}><RefSelect path="/master/uoms" onChange={() => undefined} /></Form.Item>
      <Form.Item name="strength" label="Strength" rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
      <Form.Item name="pack" label="Pack" rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
      <Form.Item name="qty" label="Quantity" rules={[{ required: true }]}><Input inputMode="decimal" /></Form.Item>
    </Form>
  </Modal>;
}
