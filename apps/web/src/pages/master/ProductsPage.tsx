// Products (FG items we sell or make for a toll customer). Registration no., artwork version and quality-agreement
// date need a QA countersign (qa.product.countersign) whenever they are set or changed.
// MRP (0045): the DRAP-notified MRP per pack from a day, history kept, every record QA-countersigned; it caps every
// PKR price. Products without an MRP show NO MRP (prices are allowed with a warning).
import { useState } from 'react';
import { Alert, App, Button, Drawer, Table, Tag } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CreateProductRequest,
  RecordProductMrpRequest,
  UpdateProductRequest,
  type ProductDto,
  type ProductMrpDto,
  type RecordProductMrpResult,
} from '@albert/shared';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DocForm } from '../../components/DocForm';
import { ACTIVE_FILTER } from '../../components/DataTable';
import type { FieldDef } from '../../components/DocForm';
import { RefLabel } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { companyToday, formatDate, formatDateTime, formatPKR } from '../../lib/format';
import { MasterPage } from './MasterPage';

const productFields: FieldDef[] = [
  { name: 'customerId', label: 'Toll customer (empty = our own product)', kind: 'ref', path: '/master/customers', params: { status: 'ACTIVE' }, nullable: true },
  { name: 'hsCode', label: 'FBR HS code (0000.0000)', kind: 'text', nullable: true },
  { name: 'fbrUom', label: 'FBR unit of measure', kind: 'text', nullable: true },
  { name: 'registrationNo', label: 'DRAP registration no. (QA countersign)', kind: 'text', nullable: true },
  { name: 'artworkVersion', label: 'Artwork version (QA countersign)', kind: 'text', nullable: true },
  { name: 'qualityAgreementSignedOn', label: 'Quality agreement signed on (QA countersign)', kind: 'date', nullable: true },
];

export function ProductsPage() {
  const { can } = useAuth();
  const [mrpOf, setMrpOf] = useState<ProductDto | null>(null);
  return (
    <>
    <MasterPage<ProductDto, typeof CreateProductRequest, typeof UpdateProductRequest>
      config={{
        title: 'Products',
        intro: 'Finished-goods items with their registration and artwork. Setting or changing the regulated fields needs a QA Manager countersign.',
        path: '/master/products',
        noun: 'product',
        manageKey: 'master.product.manage',
        countersignBy: 'QA Manager',
        filters: [ACTIVE_FILTER],
        searchPlaceholder: 'Search item code, name or registration no.',
        columns: [
          { key: 'itemCode', title: 'Item code' },
          { key: 'itemName', title: 'Name' },
          { key: 'customerId', title: 'Toll customer', render: (r) => (r.customerId ? <RefLabel path="/master/customers" id={r.customerId} /> : '') },
          { key: 'hsCode', title: 'HS code' },
          { key: 'fbrUom', title: 'FBR UoM' },
          { key: 'registrationNo', title: 'Registration no.' },
          { key: 'artworkVersion', title: 'Artwork' },
          { key: 'qualityAgreementSignedOn', title: 'Quality agreement', render: (r) => formatDate(r.qualityAgreementSignedOn), exportValue: (r) => formatDate(r.qualityAgreementSignedOn) },
          {
            key: 'mrp',
            title: 'MRP (PKR / pack)',
            render: (r) => (r.mrp ? <span>{formatPKR(r.mrp.mrp)} / <RefLabel path="/master/uoms" id={r.mrp.uomId} /></span> : <Tag color="orange">NO MRP</Tag>),
            exportValue: (r) => r.mrp?.mrp ?? '',
          },
          { key: 'isActive', title: 'Status', render: (r) => <StatusTag status={r.isActive ? 'ACTIVE' : 'INACTIVE'} />, exportValue: (r) => (r.isActive ? 'ACTIVE' : 'INACTIVE') },
        ],
        isActive: (r) => r.isActive,
        create: {
          schema: CreateProductRequest,
          fields: [{ name: 'itemId', label: 'FG item', kind: 'ref', path: '/master/items', params: { type: 'FG', status: 'ACTIVE' } }, ...productFields],
        },
        edit: {
          schema: UpdateProductRequest,
          readOnly: (r) => [{ label: 'Item', value: `${r.itemCode} — ${r.itemName}` }],
          initial: (r) => ({
            customerId: r.customerId ?? '',
            registrationNo: r.registrationNo ?? '',
            hsCode: r.hsCode ?? '',
            fbrUom: r.fbrUom ?? '',
            artworkVersion: r.artworkVersion ?? '',
            qualityAgreementSignedOn: r.qualityAgreementSignedOn ?? '',
          }),
          fields: () => productFields,
        },
        extraActions: (r) => <Button type="link" onClick={() => setMrpOf(r)}>MRP</Button>,
      }}
    />
    {mrpOf && <MrpDrawer product={mrpOf} mayRecord={can('master.product.manage')} onClose={() => setMrpOf(null)} />}
    </>
  );
}

function MrpDrawer({ product, mayRecord, onClose }: { product: ProductDto; mayRecord: boolean; onClose(): void }) {
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const key = ['master', 'product-mrps', product.id];
  const history = useQuery({ queryKey: key, queryFn: () => api<ProductMrpDto[]>(`/master/products/${product.id}/mrps`) });
  const [recording, setRecording] = useState(false);
  return (
    <Drawer open onClose={onClose} width={760} title={`MRP — ${product.itemCode} ${product.itemName}`}
      extra={mayRecord && <Button type="primary" onClick={() => setRecording(true)}>Record MRP</Button>}>
      <Alert type="info" showIcon style={{ marginBottom: 12 }}
        message="The DRAP-notified MRP per pack. Every PKR price of this product (price lists, quotations, orders) must be at or below the MRP in effect on its days. New MRPs take effect today or later; each needs a QA Manager countersign." />
      <Table<ProductMrpDto>
        rowKey="id" size="small" pagination={false} loading={history.isLoading} dataSource={history.data ?? []}
        columns={[
          { title: 'From', render: (_, m) => formatDate(m.effectiveFrom) },
          { title: 'MRP (PKR)', align: 'right', render: (_, m) => formatPKR(m.mrp) },
          { title: 'Per', render: (_, m) => <RefLabel path="/master/uoms" id={m.uomId} /> },
          { title: 'DRAP notification', dataIndex: 'notificationRef' },
          { title: 'Reason', dataIndex: 'reason' },
          { title: 'Recorded', render: (_, m) => formatDateTime(m.createdAt) },
        ]}
      />
      <DocForm
        open={recording}
        title="Record MRP"
        mode="create"
        schema={RecordProductMrpRequest}
        countersignBy="QA Manager"
        initialValues={{ effectiveFrom: companyToday() }}
        fields={[
          { name: 'uomId', label: 'Pack (unit the MRP is for)', kind: 'ref', path: '/master/uoms', params: { active: 'active' } },
          { name: 'mrp', label: 'MRP (PKR per pack)', kind: 'decimal' },
          { name: 'effectiveFrom', label: 'Effective from', kind: 'date' },
          { name: 'notificationRef', label: 'DRAP notification / SRO no.', kind: 'text' },
          { name: 'reason', label: 'Reason', kind: 'text' },
        ]}
        onCancel={() => setRecording(false)}
        onSubmit={async (values, countersign) => {
          const res = await api<RecordProductMrpResult>(`/master/products/${product.id}/mrps`, { method: 'POST', body: countersign ? { ...values, countersign } : values });
          setRecording(false);
          await qc.invalidateQueries({ queryKey: key });
          await qc.invalidateQueries({ queryKey: ['master-page', '/master/products'] });
          if (res.pricesAbove.length > 0) {
            modal.warning({
              title: 'Prices above the new MRP',
              content: `These prices are refused from ${formatDate(values.effectiveFrom)}; put new prices on a new list: ${res.pricesAbove.map((p) => `${p.priceListCode} (${p.unitPrice} > ${p.mrpCeiling})`).join(', ')}`,
            });
          } else {
            void message.success('MRP recorded');
          }
        }}
      />
    </Drawer>
  );
}
