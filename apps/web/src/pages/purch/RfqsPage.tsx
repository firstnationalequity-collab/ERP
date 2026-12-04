import { useState } from 'react';
import { Alert, Button, DatePicker, Descriptions, Drawer, Input, Modal, Select, Space, Table, Typography } from 'antd';
import dayjs from 'dayjs';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  AwardRfqRequest, CreateRfqRequest, Incoterm, RecordRfqOffer, RfqStatus,
  type PoDto, type PrDto, type RfqDto, type RfqOfferDto, type RfqSummary,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { RefLabel, RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { companyToday, formatDate, formatDecimal, toBusinessDate } from '../../lib/format';
import { downloadExcel, exportFileName } from '../../lib/excel';

const key = ['purch', 'rfqs'];
export function RfqsPage() {
  const { can } = useAuth();
  const client = useQueryClient();
  const [selected, select] = useState<string>();
  const [creating, setCreating] = useState(false);
  const manage = can('purch.po.manage');
  const refresh = () => client.invalidateQueries({ queryKey: key });
  return <>
    <PageHeader title="Requests for quotation" extra={manage && <Button type="primary" onClick={() => setCreating(true)}>New RFQ</Button>} />
    <DataTable<RfqSummary> title="Requests for quotation" path="/purch/rfqs" queryKey={key} onRowClick={(row) => select(row.id)}
      filters={[statusFilter(RfqStatus)]} searchPlaceholder="RFQ number" columns={[
        { key: 'docNo', title: 'RFQ', render: (row) => row.docNo },
        { key: 'prDocNo', title: 'Requisition', render: (row) => row.prDocNo },
        { key: 'requestDate', title: 'Requested', render: (row) => formatDate(row.requestDate) },
        { key: 'status', title: 'Status', render: (row) => <StatusTag status={row.status} /> },
      ]} />
    {creating && <CreateRfq close={() => setCreating(false)} saved={async (id) => { await refresh(); select(id); }} />}
    {selected && <RfqDetails key={selected} id={selected} close={() => select(undefined)} manage={manage} refresh={refresh} />}
  </>;
}

function CreateRfq({ close, saved }: { close(): void; saved(id: string): Promise<void> }) {
  const [loaded, setLoaded] = useState('');
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [vendors, setVendors] = useState<(string | undefined)[]>([undefined, undefined, undefined]);
  const pr = useQuery({ queryKey: ['purch', 'pr', loaded], enabled: !!loaded, queryFn: () => api<PrDto>(`/purch/prs/${loaded}`) });
  return <RfqModal title="New RFQ" close={close} save={async () => {
    const input = CreateRfqRequest.parse({
      prId: loaded, vendorIds: vendors.filter((id): id is string => !!id),
      lines: Object.entries(quantities).filter(([, qty]) => qty.trim()).map(([prLineId, qty]) => ({ prLineId, qty })),
    });
    const result = await api<RfqDto>('/purch/rfqs', { method: 'POST', body: input });
    await saved(result.id);
  }}>
    <RefSelect path="/purch/prs" value={loaded || undefined} placeholder="Approved requisition"
      params={{ status: 'SUBMITTED' }} aria-label="Approved requisition"
      onChange={(id) => { setQuantities({}); setLoaded(id ?? ''); }} />
    {pr.isError && <Alert type="error" message={errorText(pr.error)} />}
    {pr.data && <>
      <Typography.Text strong>{pr.data.docNo}</Typography.Text>
      <Table size="small" rowKey="id" dataSource={pr.data.lines} pagination={false} columns={[
        { title: 'Item', render: (_, line) => line.itemCode },
        { title: 'Requested', dataIndex: 'qty' },
        { title: 'RFQ quantity', render: (_, line) => <Input aria-label={`${line.itemCode} quantity`} inputMode="decimal" value={quantities[line.id] ?? ''}
          onChange={(event) => setQuantities({ ...quantities, [line.id]: event.target.value })} /> },
      ]} />
      <Typography.Text strong>Vendors to invite</Typography.Text>
      {vendors.map((vendor, index) => <div key={index}><RefSelect path="/master/vendors" params={{ status: 'ACTIVE' }} aria-label={`Vendor ${index + 1}`}
        value={vendor} onChange={(value) => setVendors((current) => current.map((id, offset) => offset === index ? value : id))} /></div>)}
      <Button disabled={vendors.length >= 50} onClick={() => setVendors([...vendors, undefined])}>Add vendor</Button>
    </>}
  </RfqModal>;
}

function RfqDetails({ id, manage, close, refresh }: { id: string; manage: boolean; close(): void; refresh(): Promise<void> }) {
  const query = useQuery({ queryKey: [...key, id], queryFn: () => api<RfqDto>(`/purch/rfqs/${id}`) });
  const [offer, setOffer] = useState<RfqOfferDto>();
  const [award, setAward] = useState<RfqOfferDto>();
  const [waiver, setWaiver] = useState(false);
  const row = query.data;
  const editable = manage && (row?.status === 'OPEN' || row?.status === 'WAIVED');
  return <Drawer open width={950} title={row?.docNo ?? 'RFQ'} onClose={close}
    extra={manage && row?.status === 'OPEN' && <Button onClick={() => setWaiver(true)}>Request waiver</Button>}>
    {query.isError && <Alert type="error" message={errorText(query.error)} />}
    {row && <>
      <Descriptions size="small" items={[
        { key: 'pr', label: 'Requisition', children: row.prDocNo },
        { key: 'status', label: 'Status', children: <StatusTag status={row.status} /> },
        { key: 'quotes', label: 'Vendor quotes', children: row.offers.filter((entry) => entry.quoteNo).length },
        { key: 'limit', label: 'Three quotes above', children: row.minValue === null ? 'Threshold pending configuration' : `PKR ${formatDecimal(row.minValue)}` },
        ...(row.waiverReason ? [{ key: 'waiver', label: 'Waiver reason', children: row.waiverReason }] : []),
        ...(row.poId ? [{ key: 'po', label: 'Order', children: <Link to={`/purch/orders?id=${row.poId}`}>Open purchase order</Link> }] : []),
      ]} />
      <Typography.Title level={5}>Comparative statement</Typography.Title>
      <Table<RfqOfferDto> rowKey="id" size="small" dataSource={row.offers} pagination={false} scroll={{ x: true }} columns={[
        { title: 'Vendor', dataIndex: 'vendorName' },
        { title: 'Quote', render: (_, entry) => entry.quoteNo ? `${entry.quoteNo} · ${formatDate(entry.quoteDate)}` : 'Awaiting quote' },
        ...row.lines.map((line) => ({ title: <RefLabel path="/master/items" id={line.itemId} />, render: (_: unknown, entry: RfqOfferDto) =>
          entry.prices?.[line.prLineId] ? `${entry.prices[line.prLineId]} / unit` : '—' })),
        { title: 'Delivery', render: (_, entry) => formatDate(entry.deliveryDate) },
        { title: 'Total', render: (_, entry) => entry.total === null ? '—' : `${entry.currency} ${formatDecimal(entry.total)}` },
        { title: 'PKR', render: (_, entry) => entry.totalPkr === null ? '—' : formatDecimal(entry.totalPkr) },
        { title: 'Action', render: (_, entry) => entry.id === row.selectedOfferId ? 'Selected' : editable &&
          (entry.quoteNo ? <Button onClick={() => setAward(entry)}>Select and create PO</Button> : <Space>
            <Button onClick={() => setOffer(entry)}>Record quote</Button>
            <RequestFile row={row} offer={entry} />
          </Space>) },
      ]} />
      {offer && <OfferModal row={row} offer={offer} refresh={refresh} close={() => setOffer(undefined)} />}
      {award && <AwardModal row={row} offer={award} refresh={refresh} close={() => setAward(undefined)} />}
    </>}
    {waiver && <ReasonModal open title="Request a three-quote waiver" reasonRequired onCancel={() => setWaiver(false)}
      onSubmit={async (reason) => {
        await api(`/purch/rfqs/${id}/request-waiver`, { method: 'POST', body: { reason } });
        await refresh();
        setWaiver(false);
      }} />}
  </Drawer>;
}

function RequestFile({ row, offer }: { row: RfqDto; offer: RfqOfferDto }) {
  const [error, setError] = useState('');
  async function download() {
    setError('');
    try {
      const items = await Promise.all(row.lines.map((line) => api<{ code: string; name: string }>(`/master/items/${line.itemId}`)));
      const lines = row.lines.map((line, i) => ({ ...line, item: `${items[i]?.code} · ${items[i]?.name}` }));
      await downloadExcel(exportFileName(`${row.docNo}-${offer.vendorId}`, companyToday()), 'Quote request', [
        { title: 'Reference', value: () => row.docNo },
        { title: 'Vendor', value: () => offer.vendorName },
        { title: 'Requested on', value: () => row.requestDate },
        { title: 'Item', value: (line) => line.item },
        { title: 'Quantity (base unit)', value: (line) => line.qty },
        { title: 'Unit price', value: () => '' },
        { title: 'Currency', value: () => '' },
        { title: 'Delivery date', value: () => '' },
      ], lines);
    } catch (err) { setError(errorText(err)); }
  }
  return <><Button onClick={() => void download()}>Download request</Button>{error && <Typography.Text type="danger">{error}</Typography.Text>}</>;
}

function OfferModal({ row, offer, close, refresh }: { row: RfqDto; offer: RfqOfferDto; close(): void; refresh(): Promise<void> }) {
  const [quoteNo, setQuoteNo] = useState('');
  const [quoteDate, setQuoteDate] = useState(companyToday());
  const [deliveryDate, setDeliveryDate] = useState<string | null>(null);
  const [currency, setCurrency] = useState('PKR');
  const [prices, setPrices] = useState<Record<string, string>>({});
  return <RfqModal title={`Vendor quote from ${offer.vendorName}`} close={close} save={async () => {
    const body = RecordRfqOffer.parse({ quoteNo, quoteDate, deliveryDate, currency, prices });
    await api(`/purch/rfqs/${row.id}/offers/${offer.id}`, { method: 'POST', body });
    await refresh();
  }}>
    <Input aria-label="Quote reference" placeholder="Vendor quote reference" value={quoteNo} onChange={(event) => setQuoteNo(event.target.value)} />
    <Space wrap>
      <label>Quote date <DatePicker value={dayjs(quoteDate)} onChange={(date) => setQuoteDate(date ? toBusinessDate(date) : '')} /></label>
      <label>Delivery date <DatePicker value={deliveryDate ? dayjs(deliveryDate) : null} onChange={(date) => setDeliveryDate(date ? toBusinessDate(date) : null)} /></label>
      <label>Currency <Input maxLength={3} value={currency} onChange={(event) => setCurrency(event.target.value)} /></label>
    </Space>
    {row.lines.map((line) => <label key={line.prLineId}>
      <RefLabel path="/master/items" id={line.itemId} /> · {line.qty}
      <Input aria-label="Unit price" inputMode="decimal" placeholder="Unit price" value={prices[line.prLineId] ?? ''}
        onChange={(event) => setPrices({ ...prices, [line.prLineId]: event.target.value })} />
    </label>)}
  </RfqModal>;
}

function AwardModal({ row, offer, close, refresh }: { row: RfqDto; offer: RfqOfferDto; close(): void; refresh(): Promise<void> }) {
  const [poDate, setPoDate] = useState(companyToday());
  const [incoterm, setIncoterm] = useState<string>();
  return <RfqModal title={`Create PO for ${offer.vendorName}`} close={close} save={async () => {
    const body = AwardRfqRequest.parse({ offerId: offer.id, poDate, incoterm });
    await api<PoDto>(`/purch/rfqs/${row.id}/award`, { method: 'POST', body });
    await refresh();
  }}>
    <label>PO date <DatePicker value={dayjs(poDate)} onChange={(date) => setPoDate(date ? toBusinessDate(date) : '')} /></label>
    <Select allowClear value={incoterm} placeholder="Incoterm for an import order" onChange={setIncoterm}
      options={Incoterm.map((value) => ({ value, label: value }))} />
  </RfqModal>;
}

function RfqModal({ title, close, save, children }: { title: string; close(): void; save(): Promise<void>; children: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <Modal open title={title} width={660} onCancel={close} confirmLoading={busy} onOk={() => void (async () => {
    setBusy(true);
    setError('');
    try { await save(); close(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  })()}>
    <Space direction="vertical" style={{ display: 'flex' }}>
      {error && <Alert type="error" message={error} />}
      {children}
    </Space>
  </Modal>;
}
