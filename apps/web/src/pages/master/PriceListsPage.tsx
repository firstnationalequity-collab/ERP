// Price lists (Sales Manager, master.price.manage): a list per customer or general, with a validity range, and
// lines of item + unit + price. Lines are deactivated, never deleted. 0045: a new or copied list is DRAFT and prices
// nothing until another Sales Manager approves it (approvals inbox); approved = locked. A day that has passed keeps its
// prices (0044). "New prices" makes a DRAFT copy; the old list ends the day before once the copy is approved.
// Every PKR price is capped by the product's MRP (shown per line; no MRP recorded = warning only).
import { useState } from 'react';
import { Alert, App, Button, Drawer, Space, Table, Tag, Tooltip } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CreatePriceListLineRequest,
  CreatePriceListRequest,
  SupersedePriceListRequest,
  UpdatePriceListLineRequest,
  UpdatePriceListRequest,
  type PriceListDto,
  type PriceListLineDto,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ACTIVE_FILTER } from '../../components/DataTable';
import { DocForm, type FieldDef } from '../../components/DocForm';
import { ReasonModal } from '../../components/ReasonModal';
import { RefLabel } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { companyToday, formatDate, formatRate } from '../../lib/format';
import { MasterPage } from './MasterPage';

const listFields: FieldDef[] = [
  { name: 'name', label: 'Name', kind: 'text' },
  { name: 'customerId', label: 'Customer (empty = general list)', kind: 'ref', path: '/master/customers', nullable: true },
  { name: 'currency', label: 'Currency (ISO)', kind: 'text' },
  { name: 'validFrom', label: 'Valid from', kind: 'date' },
  { name: 'validTo', label: 'Valid to (empty = open-ended)', kind: 'date', nullable: true },
];

/** The list was in force on a day before today: its lines, customer, currency and first day are fixed. */
const inForce = (l: PriceListDto) => l.status === 'ACTIVE' && l.validFrom < companyToday();

/** MRP column: the cap in this unit, or a warning. */
function MrpCell({ line, currency }: { line: PriceListLineDto; currency: string }) {
  if (currency !== 'PKR') return <span>n/a (export)</span>;
  if (line.mrpWarning === 'MRP_MISSING') return <Tooltip title="No MRP recorded for this product: Regulatory to enter it (Products → MRP)"><Tag color="orange">NO MRP</Tag></Tooltip>;
  if (line.mrpWarning === 'MRP_UNIT_NOT_CONVERTIBLE') return <Tooltip title="The MRP is per another unit with no conversion to this one"><Tag color="red">UNIT?</Tag></Tooltip>;
  return <span>{line.mrpCeiling ? formatRate(line.mrpCeiling) : ''}</span>;
}

export function PriceListsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [open, setOpen] = useState<PriceListDto | null>(null);
  const [superseding, setSuperseding] = useState<PriceListDto | null>(null);
  return (
    <>
      <MasterPage<PriceListDto, typeof CreatePriceListRequest, typeof UpdatePriceListRequest>
        config={{
          title: 'Price lists',
          path: '/master/price-lists',
          noun: 'price list',
          manageKey: 'master.price.manage',
          filters: [ACTIVE_FILTER],
          onRowClick: setOpen,
          columns: [
            { key: 'code', title: 'Code' },
            { key: 'name', title: 'Name' },
            { key: 'customerId', title: 'Customer', render: (r) => (r.customerId ? <RefLabel path="/master/customers" id={r.customerId} /> : 'General') },
            { key: 'currency', title: 'Currency' },
            { key: 'validFrom', title: 'Valid from', render: (r) => formatDate(r.validFrom), exportValue: (r) => formatDate(r.validFrom) },
            { key: 'validTo', title: 'Valid to', render: (r) => formatDate(r.validTo), exportValue: (r) => formatDate(r.validTo) },
            {
              key: 'isActive',
              title: 'Status',
              render: (r) => (
                <Space size={4}>
                  <StatusTag status={r.isActive ? r.status : 'INACTIVE'} />
                  {r.isActive && inForce(r) && <Tag color="blue">IN FORCE</Tag>}
                  {r.supersedesId && r.status !== 'ACTIVE' && <Tag>NEW PRICES</Tag>}
                </Space>
              ),
              exportValue: (r) => (r.isActive ? r.status : 'INACTIVE'),
            },
          ],
          isActive: (r) => r.isActive,
          create: { schema: CreatePriceListRequest, initial: { currency: 'PKR' }, fields: [{ name: 'code', label: 'Code', kind: 'text' }, ...listFields] },
          edit: {
            schema: UpdatePriceListRequest,
            readOnly: (r) => [{ label: 'Code', value: r.code }],
            initial: (r) => ({ name: r.name, customerId: r.customerId ?? '', currency: r.currency, validFrom: r.validFrom, validTo: r.validTo ?? '' }),
            fields: () => listFields,
          },
          extraActions: (r) => (
            <Space size={0}>
              <Button type="link" onClick={() => setOpen(r)}>Lines</Button>
              {can('master.price.manage') && r.isActive && r.status === 'ACTIVE' && <Button type="link" onClick={() => setSuperseding(r)}>New prices</Button>}
            </Space>
          ),
        }}
      />
      {open && <PriceListLinesDrawer list={open} onClose={() => setOpen(null)} />}
      {superseding && (
        <DocForm
          open
          title={`New prices for ${superseding.code}`}
          mode="create"
          schema={SupersedePriceListRequest}
          initialValues={{ validFrom: companyToday() }}
          readOnly={[{ label: 'Ends', value: 'A DRAFT copy with the active lines. When the copy is approved, this list ends the day before it starts.' }]}
          fields={[
            { name: 'code', label: 'New list code', kind: 'text' },
            { name: 'name', label: 'Name', kind: 'text' },
            { name: 'validFrom', label: 'New prices from (today or later)', kind: 'date' },
          ]}
          onCancel={() => setSuperseding(null)}
          onSubmit={async (values) => {
            const created = await api<PriceListDto>(`/master/price-lists/${superseding.id}/supersede`, { method: 'POST', body: values });
            void message.success(`${created.code} created as DRAFT: change its prices, then submit it for approval`);
            setSuperseding(null);
            await qc.invalidateQueries({ queryKey: ['master-page', '/master/price-lists'] });
            setOpen(created);
          }}
        />
      )}
    </>
  );
}

function PriceListLinesDrawer({ list, onClose }: { list: PriceListDto; onClose(): void }) {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const key = ['master', 'price-list', list.id];
  const detail = useQuery({ queryKey: key, queryFn: () => api<PriceListDto>(`/master/price-lists/${list.id}`) });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<PriceListLineDto | null>(null);
  const [toggling, setToggling] = useState<PriceListLineDto | null>(null);
  const current = detail.data ?? list;
  const fixed = inForce(current);
  const mayManage = can('master.price.manage') && current.status === 'DRAFT';
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: key });
    await qc.invalidateQueries({ queryKey: ['master-page', '/master/price-lists'] });
  };
  const submit = () =>
    modal.confirm({
      title: 'Submit for approval?',
      content: 'The list is locked while another Sales Manager reviews it. It prices nothing until approved; if rejected it returns to DRAFT.',
      okText: 'Submit',
      onOk: async () => {
        try {
          await api(`/master/price-lists/${list.id}/submit`, { method: 'POST' });
          void message.success('Submitted; it waits in the Sales Managers’ approvals');
          await refresh();
        } catch (err) {
          void message.error(errorText(err));
        }
      },
    });

  return (
    <Drawer open onClose={onClose} width={760} title={`${list.code} — ${list.name}`} extra={mayManage && <Space><Button onClick={() => setAdding(true)}>Add line</Button><Button type="primary" onClick={submit}>Submit for approval</Button></Space>}>
      <Space style={{ marginBottom: 12 }}><StatusTag status={current.status} />{current.submittedBy && current.status === 'PENDING_APPROVAL' && <span>Waiting in the approvals inbox</span>}</Space>
      {current.status === 'DRAFT' && (
        <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="DRAFT: these prices are not used until the list is submitted and approved by another Sales Manager." />
      )}
      {current.status === 'ACTIVE' && !fixed && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }} message='Approved: these prices are locked. Use "New prices" for a new list.' />
      )}
      {fixed && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={`In force since ${formatDate(list.validFrom)}: these prices are fixed. Use "New prices" to start new prices from today or a later day.`}
        />
      )}
      <Table<PriceListLineDto>
        rowKey="id"
        size="small"
        loading={detail.isLoading}
        dataSource={detail.data?.lines ?? []}
        pagination={false}
        scroll={{ x: true }}
        columns={[
          { title: 'Item', render: (_, l) => <RefLabel path="/master/items" id={l.itemId} /> },
          { title: 'Unit', render: (_, l) => <RefLabel path="/master/uoms" id={l.uomId} /> },
          { title: `Unit price (${list.currency})`, align: 'right', render: (_, l) => formatRate(l.unitPrice) },
          { title: 'MRP cap (this unit)', align: 'right', render: (_, l) => <MrpCell line={l} currency={list.currency} /> },
          { title: 'Status', render: (_, l) => <StatusTag status={l.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
          {
            title: '',
            render: (_, l) =>
              mayManage && (
                <Space size={0}>
                  <Button type="link" onClick={() => setEditing(l)}>Edit price</Button>
                  <Button type="link" danger={l.isActive} onClick={() => setToggling(l)}>{l.isActive ? 'Deactivate' : 'Activate'}</Button>
                </Space>
              ),
          },
        ]}
      />
      <DocForm
        open={adding}
        title="Add price line"
        mode="create"
        schema={CreatePriceListLineRequest}
        fields={[
          { name: 'itemId', label: 'Item', kind: 'ref', path: '/master/items', params: { status: 'ACTIVE' } },
          { name: 'uomId', label: 'Unit', kind: 'ref', path: '/master/uoms', params: { active: 'active' } },
          { name: 'unitPrice', label: `Unit price (${list.currency})`, kind: 'decimal' },
        ]}
        onCancel={() => setAdding(false)}
        onSubmit={async (values) => {
          await api(`/master/price-lists/${list.id}/lines`, { method: 'POST', body: values });
          void message.success('Line added');
          setAdding(false);
          await refresh();
        }}
      />
      {editing && (
        <DocForm
          open
          title="Edit price"
          mode="edit"
          schema={UpdatePriceListLineRequest}
          initialValues={{ unitPrice: editing.unitPrice }}
          readOnly={[{ label: 'Item', value: <RefLabel path="/master/items" id={editing.itemId} /> }, { label: 'Unit', value: <RefLabel path="/master/uoms" id={editing.uomId} /> }]}
          fields={[{ name: 'unitPrice', label: `Unit price (${list.currency})`, kind: 'decimal' }]}
          onCancel={() => setEditing(null)}
          onSubmit={async (values) => {
            await api(`/master/price-list-lines/${editing.id}`, { method: 'PATCH', body: values });
            setEditing(null);
            await refresh();
          }}
        />
      )}
      <ReasonModal
        open={toggling !== null}
        title={toggling?.isActive ? 'Deactivate price line' : 'Activate price line'}
        reasonRequired={toggling?.isActive ?? false}
        danger={toggling?.isActive}
        onCancel={() => setToggling(null)}
        onSubmit={async (reason) => {
          if (!toggling) return;
          await api(`/master/price-list-lines/${toggling.id}/${toggling.isActive ? 'deactivate' : 'activate'}`, { method: 'POST', body: reason ? { reason } : {} });
          setToggling(null);
          await refresh();
        }}
      />
    </Drawer>
  );
}
