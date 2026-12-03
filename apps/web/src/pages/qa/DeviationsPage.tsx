import { useState } from 'react';
import { useDocumentId } from '../../lib/useDocumentId';
import { Alert, App, Button, Descriptions, Form, Input, Modal, Select, Space, Table } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DeviationCategory, RaiseDeviationRequest, ReviewDeviationRequest, type BatchStagesDto, type DeviationDto, type Page, type ProductionOrderDto, type ProductionOutputsDto, type ProductionRequirementDto } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { StatusTag } from '../../components/StatusTag';

export function DeviationsPage() {
  const [activeId, setActiveId] = useDocumentId();
  const [editing, setEditing] = useState<'raise' | 'review' | null>(null);
  const [closing, setClosing] = useState<DeviationDto | null>(null);
  const [form] = Form.useForm();
  const selectedOrder = Form.useWatch<string | undefined>('orderId', form);
  const { can, user } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const queryKey = ['qa', 'deviations'];
  const rows = useQuery({ queryKey, queryFn: () => api<DeviationDto[]>('/qa/deviations') });
  const detail = useQuery({ queryKey: [...queryKey, activeId], enabled: !!activeId, queryFn: () => api<DeviationDto>(`/qa/deviations/${activeId}`) });
  const active = detail.data ?? null;
  const batches = useQuery({
    queryKey: ['prod', 'orders', 'deviation-picker'],
    queryFn: () => api<Page<ProductionOrderDto>>('/prod/orders?pageSize=200'),
    enabled: editing === 'raise',
  });
  const stages = useQuery({
    queryKey: ['prod', 'orders', selectedOrder, 'stages'],
    queryFn: () => api<BatchStagesDto>(`/prod/orders/${selectedOrder}/stages`),
    enabled: editing === 'raise' && Boolean(selectedOrder),
  });
  const materials = useQuery({
    queryKey: ['prod', 'orders', selectedOrder, 'deviation-materials'],
    queryFn: () => api<ProductionRequirementDto>(`/prod/orders/${selectedOrder}/requirement`),
    enabled: editing === 'raise' && Boolean(selectedOrder),
  });
  const outputs = useQuery({
    queryKey: ['prod', 'orders', selectedOrder, 'outputs'],
    queryFn: () => api<ProductionOutputsDto>(`/prod/orders/${selectedOrder}/outputs`),
    enabled: editing === 'raise' && Boolean(selectedOrder),
  });
  const lotOptions = new Map<string, string>();
  for (const lot of materials.data?.basis === 'RESERVED' ? materials.data.materials.flatMap((m) => m.lots) : []) {
    lotOptions.set(lot.lotId, lot.lotNo);
  }
  for (const output of outputs.data?.outputs ?? []) {
    if (output.lotId && output.lotNo) lotOptions.set(output.lotId, output.lotNo);
  }
  const action = async (url: string, body: object) => {
    const row = await api<DeviationDto>(url, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
    setActiveId(row.id);
    await qc.invalidateQueries({ queryKey: ['qa'] });
  };
  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <PageHeader title="Deviations" />
      {can('qa.deviation.manage') && <Button type="primary" onClick={() => { form.resetFields(); setEditing('raise'); }}>Raise deviation</Button>}
      {rows.isError && <Alert type="error" showIcon message={errorText(rows.error)} />}
      <Table<DeviationDto> rowKey="id" loading={rows.isLoading} dataSource={rows.data ?? []} columns={[
        { title: 'Deviation', dataIndex: 'docNo' },
        { title: 'Batch', dataIndex: 'batchNo' },
        { title: 'Category', dataIndex: 'category' },
        { title: 'Status', render: (_, row) => <StatusTag status={row.status} /> },
        { title: 'Action', render: (_, row) => <Button onClick={() => setActiveId(row.id)}>Open</Button> },
      ]} />
      <Modal open={!!activeId && editing === null && closing === null} title={active?.docNo}
        onCancel={() => setActiveId(null)} footer={active && <Space>
          {active.status === 'OPEN' && can('qa.deviation.manage') && <Button onClick={() => { form.resetFields(); setEditing('review'); }}>Review</Button>}
          {active.status === 'UNDER_REVIEW' && can('qa.deviation.close') && (
            <Button type="primary" disabled={active.createdBy === user?.id} onClick={() => setClosing(active)}>Close deviation</Button>
          )}
        </Space>}>
        {detail.isError && <Alert showIcon type="error" message={errorText(detail.error)} />}
        {active && <Descriptions column={1} size="small" items={[
          { key: 'batch', label: 'Batch', children: active.batchNo },
          { key: 'status', label: 'Status', children: <StatusTag status={active.status} /> },
          { key: 'description', label: 'Description', children: active.description },
          { key: 'impact', label: 'Impact assessment', children: active.impactAssessment },
          { key: 'capa', label: 'CAPA', children: active.capa },
          { key: 'conclusion', label: 'Conclusion', children: active.conclusion },
        ]} />}
      </Modal>
      <Modal open={editing !== null} title={editing === 'raise' ? 'Raise deviation' : 'Review deviation'}
        onCancel={() => setEditing(null)} onOk={() => form.submit()} destroyOnClose>
        <Form form={form} layout="vertical" preserve={false} onFinish={async (values: unknown) => {
          try {
            if (editing === 'raise') await action('/qa/deviations', RaiseDeviationRequest.parse(values));
            else if (active) await action(`/qa/deviations/${active.id}/review`, ReviewDeviationRequest.parse(values));
            setEditing(null);
          } catch (err) {
            void message.error(errorText(err));
          }
        }}>
          {editing === 'raise' ? <>
            <Form.Item name="orderId" label="Batch" rules={[{ required: true }]}>
              <Select showSearch optionFilterProp="label" loading={batches.isLoading}
                onChange={() => form.setFieldsValue({ lotId: undefined, stageId: undefined })}
                options={batches.data?.items.filter((b) => !['CANCELLED', 'REJECTED', 'RELEASED_FOR_SALE'].includes(b.status))
                  .map((b) => ({ value: b.id, label: b.batchNo }))} />
            </Form.Item>
            <Form.Item name="category" label="Category" rules={[{ required: true }]}>
              <Select options={DeviationCategory.map((value) => ({ value, label: value.replaceAll('_', ' ') }))} />
            </Form.Item>
            <Form.Item name="lotId" label="Lot (optional)">
              <Select allowClear disabled={!selectedOrder} options={[...lotOptions].map(([value, label]) => ({ value, label }))} />
            </Form.Item>
            <Form.Item name="stageId" label="Stage (optional)">
              <Select allowClear disabled={!selectedOrder} options={stages.data?.stages.map((stage) => ({ value: stage.id, label: stage.name }))} />
            </Form.Item>
            <Form.Item name="description" label="Description" rules={[{ required: true, min: 10 }]}><Input.TextArea maxLength={2000} /></Form.Item>
          </> : <>
            <Form.Item name="impactAssessment" label="Impact assessment" rules={[{ required: true, min: 10 }]}><Input.TextArea maxLength={2000} /></Form.Item>
            <Form.Item name="capa" label="CAPA" rules={[{ required: true, min: 3 }]}><Input.TextArea maxLength={2000} /></Form.Item>
          </>}
        </Form>
      </Modal>
      <ESignModal open={closing !== null} title={`Close ${closing?.docNo ?? ''}`} meaning="APPROVED"
        summary="Enter the investigation conclusion in the reason field and sign."
        onCancel={() => setClosing(null)} onSubmit={async ({ signature }) => {
          if (!closing) return;
          await action(`/qa/deviations/${closing.id}/close`, { signature });
          setClosing(null);
        }} />
    </Space>
  );
}
