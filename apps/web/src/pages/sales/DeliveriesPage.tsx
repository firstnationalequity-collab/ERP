import { useEffect, useState } from 'react';
import { useDocumentId } from '../../lib/useDocumentId';
import { Alert, App, Button, Drawer, Form, Input, Modal, Select, Space, Table, Typography } from 'antd';
import { FinancialImpact } from '../../components/FinancialImpact';
import { AttachmentsPanel } from '../../components/Attachments';
import { DispatchTransport } from '@albert/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateDeliveryRequest, DeliveryStatus, PickDeliveryRequest, ReceiveReturnRequest } from '@albert/shared';
import { api, apiBlob, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { StatusTag } from '../../components/StatusTag';
import { saveBlob } from '../../lib/excel';

const path = '/sales/deliveries';
type Delivery = { id: string; docNo: string; orderNo: string; customerName: string; status: DeliveryStatus; fileName: string | null };
type Detail = Delivery & {
  dispatchEvidence: { id: string; vehicle: string | null; driver: string | null; transporter: string | null } | null;
  lines: { id: string; lineNo: number; itemName: string; qty: string; baseQty: string }[];
  picks: { id: string; lineId: string; lotNo: string; qty: string; returnable: string; overrideReason: string | null }[];
};
type Source = { id: string; docNo: string; customerName: string };
type SourceLine = { id: string; lineNo: number; itemName: string; openQty: string };
type Pick = PickDeliveryRequest['picks'][number];
type Location = { id: string; code: string; name: string };
type Plan = {
  proposed: Pick[];
  locations: Location[];
  rows: { lineId: string; shortage: string; candidates: { lotId: string; lotNo: string; expiryDate: string | null; locations: { locationId: string }[] }[] }[];
};
type Receipt = { receipt: { id: string; docNo: string; lotId: string; qty: string; reason: string }; deliveryNo: string; lotNo: string | null; lotStatus: string | null };

function PickForm({ delivery, saved }: { delivery: Detail; saved: () => Promise<void> }) {
  const [picks, setPicks] = useState<Pick[]>([]);
  const [reason, setReason] = useState('');
  const [barcode, setBarcode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const plan = useQuery({ queryKey: ['deliveries', delivery.id, 'plan'], queryFn: () => api<Plan>(`${path}/${delivery.id}/pick-proposal`) });
  useEffect(() => { if (plan.data) setPicks(plan.data.proposed); }, [plan.data]);
  const locationLabels = new Map(plan.data?.locations.map((location) => [location.id, location.code]));
  const replacePick = (index: number, pick: Pick) => setPicks((current) => current.map((row, i) => i === index ? pick : row));

  return <Space direction="vertical" style={{ width: '100%' }}>
    <Typography.Title level={5}>FEFO pick</Typography.Title>
    {plan.isError && <Alert type="error" message={errorText(plan.error)} />}
    {error && <Alert type="error" message={error} />}
    <Space wrap>
      {delivery.lines.map((line) => {
        const row = plan.data?.rows.find((entry) => entry.lineId === line.id);
        return <Button key={line.id} disabled={!row?.candidates.length} onClick={() => {
          const candidate = row?.candidates[0];
          const location = candidate?.locations[0];
          if (candidate && location) setPicks((existing) => [...existing, { lineId: line.id, lotId: candidate.lotId, locationId: location.locationId, qty: '' }]);
        }}>Add pick for line {line.lineNo}</Button>;
      })}
    </Space>
    <Input.Search aria-label="Scan lot number" placeholder="Scan or enter the lot number" enterButton="Match lot" value={barcode}
      onChange={(event) => setBarcode(event.target.value)} onSearch={() => {
        const scanned = barcode.trim().toUpperCase();
        const matches = picks.flatMap((pick, index) => {
          const candidate = plan.data?.rows.find((entry) => entry.lineId === pick.lineId)?.candidates.find((lot) => lot.lotNo.toUpperCase() === scanned);
          const location = candidate?.locations.find((loc) => loc.locationId === pick.locationId) ?? candidate?.locations[0];
          return candidate && location ? [{ index, pick: { ...pick, lotId: candidate.lotId, locationId: location.locationId } }] : [];
        });
        if (matches.length !== 1) {
          setError(matches.length ? 'This lot matches multiple pick rows. Choose the lot on the intended row.' : 'Use an eligible lot from one of the pick rows.');
          return;
        }
        replacePick(matches[0]!.index, matches[0]!.pick);
        setBarcode('');
        setError(undefined);
      }} />
    {plan.data?.rows.some((row) => Number(row.shortage) > 0) && <Alert type="warning" message="The proposed lots cannot fill every line." />}
    <Table<Pick> size="small" pagination={false} loading={plan.isLoading} rowKey={(_, index) => String(index)} dataSource={picks} columns={[
      { title: 'Line', render: (_, row) => delivery.lines.find((line) => line.id === row.lineId)?.itemName },
      { title: 'Lot (expiry)', render: (_, row, index) => {
        const candidates = plan.data?.rows.find((entry) => entry.lineId === row.lineId)?.candidates ?? [];
        return <Select aria-label="Lot" style={{ minWidth: 180 }} value={row.lotId} showSearch optionFilterProp="label"
          options={candidates.map((lot) => ({ value: lot.lotId, label: [lot.lotNo, lot.expiryDate?.split('-').reverse().join('-')].filter(Boolean).join(' · ') }))}
          onChange={(lotId: string) => {
            const locationId = candidates.find((lot) => lot.lotId === lotId)?.locations[0]?.locationId;
            if (locationId) replacePick(index, { ...row, lotId, locationId });
          }} />;
      } },
      { title: 'Location', render: (_, row, index) => <Select aria-label="Location" style={{ minWidth: 100 }} value={row.locationId}
        options={plan.data?.rows.find((entry) => entry.lineId === row.lineId)?.candidates.find((lot) => lot.lotId === row.lotId)?.locations
          .map((location) => ({ value: location.locationId, label: locationLabels.get(location.locationId) ?? location.locationId }))}
        onChange={(locationId: string) => replacePick(index, { ...row, locationId })} /> },
      { title: 'Stock quantity', render: (_, row, index) => <Input aria-label="Stock quantity" inputMode="decimal" value={row.qty} onChange={(event) => replacePick(index, { ...row, qty: event.target.value })} /> },
      { title: '', render: (_, row, index) => <Button onClick={() => setPicks((existing) => existing.filter((_, i) => i !== index))} aria-label={`Remove lot ${row.lotId}`}>Remove</Button> },
    ]} />
    <Input.TextArea aria-label="FEFO override reason" placeholder="Reason required if you change the FEFO lots" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
    <Button type="primary" disabled={picks.length === 0} loading={busy} onClick={async () => {
      setError(undefined);
      setBusy(true);
      try {
        await api(`${path}/${delivery.id}/pick`, { method: 'POST', body: { picks, reason: reason.trim() || undefined } });
        await saved();
      } catch (err) {
        setError(errorText(err));
      } finally {
        setBusy(false);
      }
    }}>Confirm pick</Button>
  </Space>;
}

export function DeliveriesPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [id, setId] = useDocumentId();
  const [creating, setCreating] = useState(false);
  const [sourceId, setSource] = useState<string>();
  const [orderSearch, setOrderSearch] = useState('');
  const [deliverySearch, setDeliverySearch] = useState('');
  const [qty, setQty] = useState<Record<string, string>>({});
  const [action, setAction] = useState<'dispatch' | 'cancel'>();
  const [transport, setTransport] = useState({ vehicle: '', driver: '', transporter: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const list = useQuery({ queryKey: ['deliveries', 'list', deliverySearch], queryFn: () => api<Delivery[]>(`${path}?search=${encodeURIComponent(deliverySearch)}`) });
  const sources = useQuery({ queryKey: ['deliveries', 'source-list', orderSearch], queryFn: () => api<Source[]>(`/sales/delivery-sources?search=${encodeURIComponent(orderSearch)}`), enabled: creating });
  const source = useQuery({ queryKey: ['deliveries', 'sources', sourceId], queryFn: () => api<SourceLine[]>(`/sales/delivery-sources/${sourceId}`), enabled: creating && !!sourceId });
  const detail = useQuery({ queryKey: ['deliveries', id], queryFn: () => api<Detail>(`${path}/${id}`), enabled: !!id });
  const refresh = async () => {
    setAction(undefined);
    await qc.invalidateQueries({ queryKey: ['deliveries'] });
    await qc.invalidateQueries({ queryKey: ['sales', 'orders'] });
  };
  const downloadNote = async (row: Delivery) => {
    try {
      saveBlob(await apiBlob(`${path}/${row.id}/note/pdf`), row.fileName ?? `${row.docNo}.pdf`);
    } catch (err) {
      void message.error(errorText(err));
    }
  };
  const row = detail.data;

  return <Space direction="vertical" style={{ width: '100%' }}>
    <PageHeader title="Delivery orders" />
    {can('fg.delivery.manage') && <Button type="primary" onClick={() => { setSource(undefined); setOrderSearch(''); setQty({}); setError(undefined); setCreating(true); }}>Create from sales order</Button>}
    <Input.Search aria-label="Find delivery" placeholder="Find by DO or SO number" allowClear maxLength={80} onSearch={setDeliverySearch} />
    {list.isError && <Alert type="error" message={errorText(list.error)} />}
    <Table<Delivery> rowKey="id" loading={list.isLoading} dataSource={list.data ?? []} columns={[
      { title: 'Delivery order', render: (_, delivery) => <Button type="link" onClick={() => setId(delivery.id)}>{delivery.docNo}</Button> },
      { title: 'Sales order', dataIndex: 'orderNo' },
      { title: 'Customer', dataIndex: 'customerName' },
      { title: 'Status', render: (_, delivery) => <StatusTag status={delivery.status} /> },
    ]} />
    <Modal title="Create delivery order" open={creating} onCancel={() => setCreating(false)} confirmLoading={busy}
      okText="Create draft" okButtonProps={{ disabled: !sourceId || !Object.values(qty).some((value) => Number(value) > 0) }}
      onOk={async () => {
        if (!sourceId) return;
        const body: CreateDeliveryRequest = { orderId: sourceId, lines: Object.entries(qty).filter(([, value]) => Number(value) > 0).map(([orderLineId, qty]) => ({ orderLineId, qty })) };
        setError(undefined);
        setBusy(true);
        try {
          const delivery = await api<Delivery>(path, { method: 'POST', body });
          setCreating(false);
          setId(delivery.id);
          await refresh();
        } catch (err) {
          setError(errorText(err));
        } finally {
          setBusy(false);
        }
      }}>
      {(error || sources.isError || source.isError) && <Alert type="error" message={error ?? errorText(sources.error ?? source.error)} />}
      <Form layout="vertical">
        <Form.Item label="Sales order">
          <Select value={sourceId} showSearch filterOption={false} onSearch={(value) => setOrderSearch(value.slice(0, 80))} loading={sources.isLoading}
            options={sources.data?.map((order) => ({ value: order.id, label: `${order.docNo} · ${order.customerName}` }))}
            onChange={(value: string) => { setSource(value); setQty({}); }} />
        </Form.Item>
        {(source.data ?? []).filter((line) => Number(line.openQty) > 0).map((line) =>
          <Form.Item key={line.id} label={`Line ${line.lineNo} · ${line.itemName} · Open ${line.openQty}`}>
            <Input inputMode="decimal" value={qty[line.id] ?? ''} onChange={(event) => setQty({ ...qty, [line.id]: event.target.value })} />
          </Form.Item>
        )}
      </Form>
    </Modal>
    <Drawer width={800} title={row?.docNo ?? 'Delivery order'} open={!!id} onClose={() => setId(undefined)}>
      {detail.isError && <Alert type="error" message={errorText(detail.error)} />}
      {row && <Space direction="vertical" style={{ width: '100%' }}>
        <Space wrap><Typography.Text>{row.orderNo} · {row.customerName}</Typography.Text><StatusTag status={row.status} /></Space>
        <Table<Detail['lines'][number]> size="small" rowKey="id" pagination={false} dataSource={row.lines} columns={[
          { title: 'Line', dataIndex: 'lineNo' }, { title: 'Product', dataIndex: 'itemName' },
          { title: 'Sales quantity', dataIndex: 'qty' }, { title: 'Stock quantity', dataIndex: 'baseQty' },
        ]} />
        {row.picks.length > 0 && <Table<Detail['picks'][number]> size="small" rowKey="id" pagination={false} dataSource={row.picks} columns={[
          { title: 'Picked lot', dataIndex: 'lotNo' }, { title: 'Stock quantity', dataIndex: 'qty' }, { title: 'Override reason', dataIndex: 'overrideReason' },
        ]} />}
        {row.status === 'DRAFT' && can('fg.delivery.manage') && <PickForm key={row.id} delivery={row} saved={refresh} />}
        {row.status === 'DISPATCHED' && <FinancialImpact sourceType="DELIVERY_ORDER" sourceId={row.id} />}
        {row.status === 'DISPATCHED' && <>
          {row.dispatchEvidence?.vehicle && <Typography.Text>
            {row.dispatchEvidence.vehicle} · {row.dispatchEvidence.driver} · {row.dispatchEvidence.transporter}
          </Typography.Text>}
          <Typography.Title level={5}>Customer-signed proof of delivery</Typography.Title>
          {row.dispatchEvidence ? <AttachmentsPanel recordTable="sales.dispatch_evidence" recordId={row.dispatchEvidence.id}
            canUpload={can('fg.gatepass.approve')} /> : can('fg.gatepass.approve') && <Button onClick={async () => {
              try { await api(`${path}/${row.id}/proof`, { method: 'POST' }); await refresh(); }
              catch (reason) { void message.error(errorText(reason)); }
            }}>Add proof of delivery</Button>}
        </>}
        <Space wrap>
          {(row.status === 'DRAFT' || row.status === 'PICKED') && can('fg.delivery.manage') && <Button danger onClick={() => setAction('cancel')}>Cancel delivery</Button>}
          {row.status === 'PICKED' && can('fg.gatepass.approve') && <Button type="primary" onClick={() => {
            setTransport({ vehicle: '', driver: '', transporter: '' }); setAction('dispatch');
          }}>Dispatch</Button>}
          {row.status === 'DISPATCHED' && <Button onClick={() => void downloadNote(row)}>Download delivery note</Button>}
        </Space>
      </Space>}
    </Drawer>
    <ESignModal open={action === 'dispatch'} title={`Dispatch ${row?.docNo ?? ''}`} meaning="APPROVED" onCancel={() => setAction(undefined)}
      onSubmit={async ({ signature }) => {
        if (!row) return;
        const parsed = DispatchTransport.safeParse(transport);
        if (!parsed.success) throw new Error('Enter the vehicle, driver and transporter.');
        await api(`${path}/${row.id}/dispatch`, { method: 'POST', body: { ...parsed.data, signature }, idempotencyKey: newIdempotencyKey() });
        await refresh();
      }}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Input aria-label="Vehicle" placeholder="Vehicle" value={transport.vehicle} maxLength={80}
            onChange={(e) => setTransport((value) => ({ ...value, vehicle: e.target.value }))} />
          <Input aria-label="Driver" placeholder="Driver" value={transport.driver} maxLength={120}
            onChange={(e) => setTransport((value) => ({ ...value, driver: e.target.value }))} />
          <Input aria-label="Transporter" placeholder="Transporter" value={transport.transporter} maxLength={120}
            onChange={(e) => setTransport((value) => ({ ...value, transporter: e.target.value }))} />
        </Space>
      </ESignModal>
    <ReasonModal open={action === 'cancel'} title="Cancel delivery" reasonRequired onCancel={() => setAction(undefined)} onSubmit={async (reason) => {
      if (!row) return;
      await api(`${path}/${row.id}/cancel`, { method: 'POST', body: { reason } });
      await refresh();
    }} />
  </Space>;
}

export function CustomerReturnsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [deliveryId, setDeliveryId] = useState<string>();
  const [returnLotId, setReturnLotId] = useDocumentId();
  const [search, setSearch] = useState('');
  const [form] = Form.useForm<ReceiveReturnRequest>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const deliveries = useQuery({ queryKey: ['deliveries', 'return-search', search], queryFn: () => api<Delivery[]>(`${path}?dispatched=true&search=${encodeURIComponent(search)}`), enabled: can('fg.delivery.manage') });
  const detail = useQuery({ queryKey: ['deliveries', deliveryId], queryFn: () => api<Detail>(`${path}/${deliveryId}`), enabled: !!deliveryId });
  const locations = useQuery({ queryKey: ['returns', 'locations'], queryFn: () => api<Location[]>('/sales/return-locations'), enabled: can('fg.delivery.manage') });
  const returns = useQuery({ queryKey: ['returns'], queryFn: () => api<Receipt[]>('/sales/returns') });
  const queryError = detail.error ?? returns.error ?? locations.error ?? deliveries.error;
  return <Space direction="vertical" style={{ width: '100%' }}>
    <PageHeader title="Customer returns"
      extra={returnLotId && <Button onClick={() => setReturnLotId(undefined)}>Show all returns</Button>} />
    {(error || queryError) && <Alert type="error" message={error ?? errorText(queryError)} />}
    {can('fg.delivery.manage') && <Form form={form} layout="vertical" style={{ maxWidth: 600 }} onFinish={async (body) => {
      if (!deliveryId) return;
      setError(undefined);
      setBusy(true);
      try {
        const receipt = await api<{ lotNo: string }>(`${path}/${deliveryId}/returns`, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
        form.resetFields();
        await Promise.all([qc.invalidateQueries({ queryKey: ['returns'] }), qc.invalidateQueries({ queryKey: ['deliveries', deliveryId] }), qc.invalidateQueries({ queryKey: ['qa', 'return-lots'] })]);
        void message.success(`Return lot ${receipt.lotNo} is on hold for QA`);
      } catch (err) {
        setError(errorText(err));
      } finally {
        setBusy(false);
      }
    }}>
      <Form.Item label="Dispatched delivery">
        <Select value={deliveryId} showSearch filterOption={false} onSearch={(value) => setSearch(value.slice(0, 80))} options={deliveries.data?.map((row) => ({ value: row.id, label: `${row.docNo} · ${row.customerName}` }))}
          onChange={(id: string) => { setDeliveryId(id); form.resetFields(); }} />
      </Form.Item>
      <Form.Item label="Dispatched line and lot" name="pickId" rules={[{ required: true }]}>
        <Select options={detail.data?.picks.filter((pick) => Number(pick.returnable) > 0).map((pick) => {
          const line = detail.data?.lines.find((row) => row.id === pick.lineId);
          return { value: pick.id, label: `Line ${line?.lineNo} · ${line?.itemName} · ${pick.lotNo} · Returnable ${pick.returnable}` };
        })} />
      </Form.Item>
      <Form.Item label="Returns location" name="locationId" rules={[{ required: true }]}>
        <Select options={locations.data?.map((loc) => ({ value: loc.id, label: `${loc.code} · ${loc.name}` }))} />
      </Form.Item>
      <Form.Item label="Stock quantity" name="qty" rules={[{ required: true }]}><Input inputMode="decimal" /></Form.Item>
      <Form.Item label="Reason" name="reason" rules={[{ required: true, whitespace: true, min: 3 }]}><Input.TextArea maxLength={500} /></Form.Item>
      <Button type="primary" htmlType="submit" disabled={!deliveryId} loading={busy}>Receive return</Button>
    </Form>}
    <Table<Receipt> rowKey={(row) => row.receipt.id} loading={returns.isLoading}
      expandable={can('fin.view') ? { expandedRowRender: (row) =>
        <FinancialImpact sourceType="RETURN_RECEIPT" sourceId={row.receipt.lotId} /> } : undefined}
      dataSource={(returns.data ?? []).filter((row) => !returnLotId || row.receipt.lotId === returnLotId)} columns={[
      { title: 'Receipt', dataIndex: ['receipt', 'docNo'] }, { title: 'Delivery', dataIndex: 'deliveryNo' },
      { title: 'Return lot', dataIndex: 'lotNo' }, { title: 'Stock quantity', dataIndex: ['receipt', 'qty'] },
      { title: 'Reason', dataIndex: ['receipt', 'reason'] }, { title: 'Lot status', render: (_, row) => row.lotStatus && <StatusTag status={row.lotStatus} /> },
    ]} />
  </Space>;
}
