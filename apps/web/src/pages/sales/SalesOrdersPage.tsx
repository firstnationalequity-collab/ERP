// Sales orders (M5 task 4; 0049): prices come from an ACCEPTED quotation or the price list (never typed); Confirm
// runs the credit check (open AR + unbilled confirmed orders + this order vs the limit); over the limit the order
// waits on ON_CREDIT_HOLD until the Finance Manager approves it in "My approvals". `creditHold` = the hold queue.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import {
  CreateSalesOrderRequest,
  SalesOrderStatus,
  type Page,
  type QuotationDto,
  type SalesOrderDto,
  type SalesOrderLineDto,
} from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDecimal, formatRate, toBusinessDate } from '../../lib/format';

const qKey = ['sales', 'orders'];

function issues(err: { issues: { path: (string | number)[]; message: string }[] }): string[] {
  return err.issues.map((i) => (i.path[0] === 'lines' && typeof i.path[1] === 'number' ? `Line ${i.path[1] + 1}: ${i.message}` : i.message));
}

export function SalesOrdersPage({ creditHold = false }: { creditHold?: boolean }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<SalesOrderDto | 'new' | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: qKey });
  return (
    <>
      <PageHeader
        title={creditHold ? 'Credit hold' : 'Sales orders'}
        extra={!creditHold && can('sales.order.manage') && <Button type="primary" onClick={() => setEditing('new')}>New order</Button>}
      >
        {creditHold
          ? 'Orders over their customer’s credit limit. Open one to see the check (open AR + unbilled confirmed orders + this order); approve or reject it in My approvals.'
          : 'Prices come from an accepted quotation or the price list on the order date. Confirm runs the credit check: within the limit the order is CONFIRMED, over it it waits on ON_CREDIT_HOLD for the Finance Manager.'}
      </PageHeader>
      <DataTable<SalesOrderDto>
        title={creditHold ? 'Credit hold' : 'Sales orders'}
        path="/sales/orders"
        queryKey={creditHold ? [...qKey, 'hold'] : qKey}
        params={creditHold ? { status: 'ON_CREDIT_HOLD' } : {}}
        filters={creditHold ? [] : [statusFilter(SalesOrderStatus)]}
        searchPlaceholder="Search number, customer PO or notes"
        onRowClick={(r) => setOpenId(r.id)}
        columns={[
          { key: 'docNo', title: 'Number', render: (r) => r.docNo, exportValue: (r) => r.docNo },
          { key: 'orderDate', title: 'Date', render: (r) => formatDate(r.orderDate), exportValue: (r) => formatDate(r.orderDate) },
          { key: 'customerCode', title: 'Customer', render: (r) => `${r.customerCode} — ${r.customerName}`, exportValue: (r) => `${r.customerCode} — ${r.customerName}` },
          { key: 'totalAmount', title: 'Total', render: (r) => `${r.currency} ${formatDecimal(r.totalAmount)}`, exportValue: (r) => r.totalAmount, exportFormat: 'money' },
          {
            key: 'excess',
            title: 'Over limit (PKR)',
            render: (r) => (r.creditCheck && r.creditCheck.result === 'HOLD' ? formatDecimal(r.creditCheck.excess) : '—'),
            exportValue: (r) => r.creditCheck?.excess ?? '',
          },
          { key: 'status', title: 'Status', render: (r) => <StatusTag status={r.status} /> },
        ]}
      />
      {editing && (
        <OrderEditor
          order={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async (id) => {
            await refresh();
            setOpenId(id);
          }}
        />
      )}
      {openId && <OrderDrawer id={openId} onClose={() => setOpenId(null)} onEdit={(o) => setEditing(o)} onChanged={refresh} />}
    </>
  );
}

type EditLine = { key: number; itemId?: string; uomId?: string; qty: string; quotationLineId?: string | null; label?: string };

function OrderEditor({ order, onClose, onSaved }: { order: SalesOrderDto | null; onClose(): void; onSaved(id: string): Promise<void> }) {
  const [customerId, setCustomerId] = useState<string | undefined>(order?.customerId);
  const [quotationId, setQuotationId] = useState<string | null>(order?.quotationId ?? null);
  const [currency, setCurrency] = useState<string>(order?.currency ?? 'PKR');
  const [customerPoRef, setCustomerPoRef] = useState(order?.customerPoRef ?? '');
  const [deliveryDate, setDeliveryDate] = useState<string | null>(order?.requestedDeliveryDate ?? null);
  const [notes, setNotes] = useState(order?.notes ?? '');
  const [lines, setLines] = useState<EditLine[]>(() =>
    (order?.lines ?? []).map((l, i) => ({ key: i, itemId: l.itemId, uomId: l.uomId, qty: l.qty, quotationLineId: l.quotationLineId, label: `${l.itemCode} (${l.uomCode})` })),
  );
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const accepted = useQuery({
    queryKey: ['sales', 'quotations', 'accepted', customerId],
    queryFn: () => api<Page<QuotationDto>>(`/sales/quotations?status=ACCEPTED&latestOnly=true&pageSize=200&customerId=${customerId}`),
    enabled: !!customerId,
  });
  const update = (key: number, patch: Partial<EditLine>) => setLines((cur) => cur.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  /** From a quotation: one line per quotation line, at its quantity (editable), its price carried over. */
  const pickQuotation = (id: string | null) => {
    setQuotationId(id);
    const q = accepted.data?.items.find((x) => x.id === id);
    if (!q) return setLines([]);
    setCurrency(q.currency);
    setLines(q.lines.map((l, i) => ({ key: i, itemId: l.itemId, uomId: l.uomId, qty: l.qty, quotationLineId: l.id, label: `${l.itemCode} (${l.uomCode}) @ ${formatRate(l.unitPrice)}` })));
  };

  const save = async () => {
    const body = {
      customerId,
      quotationId,
      currency,
      customerPoRef: customerPoRef || null,
      requestedDeliveryDate: deliveryDate,
      notes: notes || null,
      lines: lines.map((l) => ({ itemId: l.itemId, uomId: l.uomId, qty: l.qty, quotationLineId: l.quotationLineId ?? null })),
    };
    const parsed = CreateSalesOrderRequest.safeParse(body);
    if (!parsed.success) return setErrors(issues(parsed.error));
    setBusy(true);
    setErrors([]);
    try {
      const saved = await api<SalesOrderDto>(order ? `/sales/orders/${order.id}` : '/sales/orders', { method: order ? 'PATCH' : 'POST', body: parsed.data });
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setErrors([errorText(err)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open title={order ? `Edit ${order.docNo}` : 'New sales order'} width={1000} okText="Save" onOk={() => void save()} confirmLoading={busy} onCancel={onClose} maskClosable={false}>
      {errors.length > 0 && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={errors.map((e, i) => <div key={i}>{e}</div>)} />}
      <Space wrap style={{ marginBottom: 12 }}>
        <div style={{ width: 320 }}>
          <RefSelect
            path="/master/customers"
            params={{ status: 'ACTIVE' }}
            value={customerId}
            onChange={(v) => {
              setCustomerId(v);
              pickQuotation(null);
            }}
            placeholder="Customer"
            aria-label="Customer"
          />
        </div>
        <Select
          aria-label="Accepted quotation"
          allowClear
          placeholder="From accepted quotation (optional)"
          style={{ width: 260 }}
          disabled={!customerId}
          value={quotationId ?? undefined}
          onChange={(v?: string) => pickQuotation(v ?? null)}
          options={(accepted.data?.items ?? []).map((q) => ({ value: q.id, label: `${q.docNo}${q.version > 1 ? ` v${q.version}` : ''} — valid until ${formatDate(q.validUntil)}` }))}
        />
        <Select aria-label="Currency" value={currency} onChange={setCurrency} disabled={!!quotationId} style={{ width: 100 }} options={['PKR', 'USD', 'EUR', 'GBP'].map((c) => ({ value: c, label: c }))} />
        <Input aria-label="Customer PO" placeholder="Customer PO ref." value={customerPoRef} onChange={(e) => setCustomerPoRef(e.target.value)} style={{ width: 160 }} />
        <DatePicker
          aria-label="Requested delivery"
          placeholder="Requested delivery"
          format="DD-MM-YYYY"
          value={deliveryDate ? dayjs(deliveryDate) : null}
          onChange={(d) => setDeliveryDate(d ? toBusinessDate(d) : null)}
        />
      </Space>
      <Input.TextArea aria-label="Notes" placeholder="Notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} style={{ marginBottom: 12 }} />
      <Typography.Text type="secondary">Prices are filled in on save: {quotationId ? 'the quotation’s prices' : 'the price list in force today'}.</Typography.Text>
      <Table<EditLine>
        rowKey="key"
        size="small"
        pagination={false}
        dataSource={lines}
        columns={[
          { title: '#', width: 36, render: (_, __, i) => i + 1 },
          {
            title: 'Product',
            render: (_, l) =>
              l.quotationLineId ? (
                l.label
              ) : (
                <RefSelect path="/master/items" params={{ status: 'ACTIVE', type: 'FG' }} value={l.itemId} onChange={(v) => update(l.key, { itemId: v })} aria-label="Product" />
              ),
          },
          {
            title: 'Unit',
            width: 140,
            render: (_, l) => (l.quotationLineId ? '' : <RefSelect path="/master/uoms" value={l.uomId} onChange={(v) => update(l.key, { uomId: v })} aria-label="Unit" />),
          },
          { title: 'Quantity', width: 130, render: (_, l) => <Input aria-label="Quantity" inputMode="decimal" value={l.qty} onChange={(e) => update(l.key, { qty: e.target.value.trim() })} /> },
          { title: '', width: 40, render: (_, l) => <Button type="text" danger aria-label="Remove line" icon={<DeleteOutlined />} onClick={() => setLines((cur) => cur.filter((x) => x.key !== l.key))} /> },
        ]}
      />
      {!quotationId && (
        <Button icon={<PlusOutlined />} style={{ marginTop: 8 }} onClick={() => setLines((cur) => [...cur, { key: Math.max(0, ...cur.map((l) => l.key)) + 1, qty: '' }])}>
          Add line
        </Button>
      )}
    </Modal>
  );
}

function OrderDrawer({ id, onClose, onEdit, onChanged }: { id: string; onClose(): void; onEdit(o: SalesOrderDto): void; onChanged(): Promise<void> }) {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: [...qKey, 'detail', id], queryFn: () => api<SalesOrderDto>(`/sales/orders/${id}`) });
  const [cancelling, setCancelling] = useState(false);
  const o = detail.data;
  const manage = can('sales.order.manage');
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: qKey });
    await onChanged();
  };
  const confirm = () =>
    modal.confirm({
      title: 'Confirm the order?',
      content: 'It is dated today and re-priced, then the credit check runs. Over the limit it waits for the Finance Manager.',
      okText: 'Confirm',
      onOk: async () => {
        try {
          const res = await api<SalesOrderDto>(`/sales/orders/${id}/confirm`, { method: 'POST', idempotencyKey: newIdempotencyKey() });
          if (res.status === 'ON_CREDIT_HOLD') void message.warning('Over the credit limit: the order waits on credit hold for the Finance Manager');
          else void message.success('Confirmed');
          await reload();
        } catch (err) {
          void message.error(errorText(err));
        }
      },
    });
  const chk = o?.creditCheck;
  return (
    <Drawer
      open
      onClose={onClose}
      width={1000}
      title={o ? `Sales order ${o.docNo}` : 'Sales order'}
      extra={
        o && (
          <Space>
            {manage && o.status === 'DRAFT' && <Button onClick={() => onEdit(o)}>Edit</Button>}
            {manage && o.status === 'DRAFT' && <Button type="primary" onClick={confirm}>Confirm</Button>}
            {o.status === 'ON_CREDIT_HOLD' && can('sales.order.credit_override') && <Button type="primary" onClick={() => navigate('/approvals')}>Decide in My approvals</Button>}
            {manage && ['DRAFT', 'ON_CREDIT_HOLD', 'CONFIRMED'].includes(o.status) && <Button danger onClick={() => setCancelling(true)}>Cancel order</Button>}
          </Space>
        )
      }
    >
      {o && (
        <>
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Customer">{o.customerCode} — {o.customerName}</Descriptions.Item>
            <Descriptions.Item label="Status"><StatusTag status={o.status} /></Descriptions.Item>
            <Descriptions.Item label="Order date">{formatDate(o.orderDate)}</Descriptions.Item>
            <Descriptions.Item label="Total">{o.currency} {formatDecimal(o.totalAmount)}{o.currency !== 'PKR' && o.rateDate ? ` (rate ${formatRate(o.exchangeRate)} of ${formatDate(o.rateDate)})` : ''}</Descriptions.Item>
            <Descriptions.Item label="Quotation">{o.quotationDocNo ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="Customer PO">{o.customerPoRef ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="Requested delivery">{o.requestedDeliveryDate ? formatDate(o.requestedDeliveryDate) : '—'}</Descriptions.Item>
            <Descriptions.Item label="Created by">{o.createdByName}</Descriptions.Item>
            {o.notes && <Descriptions.Item label="Notes" span={2}>{o.notes}</Descriptions.Item>}
          </Descriptions>
          {chk && (
            <>
              <Typography.Title level={5} style={{ marginTop: 16 }}>
                Credit check of {formatDate(chk.checkedOn)} by {chk.checkedByName} <Tag color={chk.result === 'PASS' ? 'green' : 'red'}>{chk.result === 'PASS' ? 'Within limit' : 'Over limit'}</Tag>
              </Typography.Title>
              <Descriptions size="small" column={3} bordered>
                <Descriptions.Item label="Open AR">{formatDecimal(chk.openAr)}</Descriptions.Item>
                <Descriptions.Item label="Unbilled confirmed orders">{formatDecimal(chk.unbilledOrders)}</Descriptions.Item>
                <Descriptions.Item label="This order (PKR)">{formatDecimal(chk.orderAmount)}</Descriptions.Item>
                <Descriptions.Item label="Exposure">{formatDecimal(chk.exposure)}</Descriptions.Item>
                <Descriptions.Item label="Credit limit">{formatDecimal(chk.creditLimit)}</Descriptions.Item>
                <Descriptions.Item label="Over by">{formatDecimal(chk.excess)}</Descriptions.Item>
              </Descriptions>
            </>
          )}
          {o.status === 'ON_CREDIT_HOLD' && (
            <Alert style={{ marginTop: 12 }} type="warning" showIcon message="On credit hold: the Finance Manager approves or rejects it in My approvals. Whoever created or confirmed it cannot." />
          )}
          <Typography.Title level={5} style={{ marginTop: 16 }}>Lines</Typography.Title>
          <Table<SalesOrderLineDto>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={o.lines}
            columns={[
              { title: '#', dataIndex: 'lineNo', width: 40 },
              { title: 'Product', render: (_, l) => `${l.itemCode} — ${l.itemName}` },
              { title: 'Quantity', render: (_, l) => `${formatDecimal(l.qty, 4)} ${l.uomCode}` },
              { title: 'Unit price', render: (_, l) => formatRate(l.unitPrice) },
              { title: 'Price from', render: (_, l) => (l.priceSource === 'QUOTATION' ? <Tag color="blue">Quotation</Tag> : <Tag>{l.priceListCode ?? 'Price list'}</Tag>) },
              { title: 'Amount', render: (_, l) => formatDecimal(l.lineAmount) },
              { title: 'Dispatched', render: (_, l) => formatDecimal(l.dispatchedQty, 4) },
            ]}
          />
          <ReasonModal
            open={cancelling}
            title={`Cancel ${o.docNo}`}
            text="Why is the order cancelled? A waiting credit approval is withdrawn."
            reasonRequired
            okText="Cancel order"
            danger
            onCancel={() => setCancelling(false)}
            onSubmit={async (reason) => {
              await api(`/sales/orders/${id}/cancel`, { method: 'POST', body: { reason }, idempotencyKey: newIdempotencyKey() });
              setCancelling(false);
              await reload();
            }}
          />
        </>
      )}
    </Drawer>
  );
}
