// Quotations (M5 task 3; 0047): cost sheet per 1,000 per line, discount approval in "My approvals"
// (QUOTATION_DISCOUNT: up to 5% Sales Manager; above, then Finance Manager), versions (approved = locked; Revise).
// 0048: RM / PM per line can be filled from the formula (latest lot cost incl. landed cost, owner 30-11); a price below cost adds the Finance Manager.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, Modal, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { CalculatorOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  CreateQuotationRequest,
  QuotationStatus,
  UpdateQuotationRequest,
  type CostGap,
  type CostSheet,
  type EnquiryDto,
  type FormulaCostDto,
  type QuotationDto,
  type QuotationLineDto,
} from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { companyToday, formatDate, formatDecimal, formatRate, toBusinessDate } from '../../lib/format';

const qKey = ['sales', 'quotations'];
type SheetAmount = 'rmCost' | 'pmCost' | 'conversionCost' | 'overheadCost' | 'margin';
const SHEET_FIELDS: [SheetAmount, string][] = [
  ['rmCost', 'RM'],
  ['pmCost', 'PM'],
  ['conversionCost', 'Conversion'],
  ['overheadCost', 'Overhead'],
  ['margin', 'Margin'],
];

function issues(err: { issues: { path: (string | number)[]; message: string }[] }): string[] {
  return err.issues.map((i) => (i.path[0] === 'lines' && typeof i.path[1] === 'number' ? `Line ${i.path[1] + 1}: ${i.message}` : i.message));
}

export function QuotationsPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const enquiryId = params.get('enquiry');
  const enquiry = useQuery({
    queryKey: ['sales', 'enquiries', enquiryId],
    queryFn: () => api<EnquiryDto>(`/sales/enquiries/${enquiryId}`),
    enabled: !!enquiryId && can('sales.quotation.manage'),
  });
  const [editing, setEditing] = useState<QuotationDto | 'new' | null>(null);
  const [openId, setOpenId] = useState<string | null>(() => params.get('quotation'));
  const refresh = () => qc.invalidateQueries({ queryKey: qKey });
  return (
    <>
      <PageHeader title="Quotations" extra={can('sales.quotation.manage') && <Button type="primary" onClick={() => setEditing('new')}>New quotation</Button>}>
        Each line carries its cost sheet per 1,000 units. The discount is measured against the approved list price on the quotation date (or the
        cost-sheet price when there is none); up to 5% needs a Sales Manager, more also the Finance Manager. A price below the cost sheet needs the
        Finance Manager too, whatever the discount. RM and PM can be filled from the approved formula and each material’s latest lot cost (receipt price plus duty, freight and other landed cost). An approved
        quotation is locked: Revise makes a new version.
      </PageHeader>
      {enquiry.isError && <Alert type="error" message={errorText(enquiry.error)} closable onClose={() => setParams({})} />}
      {enquiryId && enquiry.data?.status && enquiry.data.status !== 'OPEN' && <Alert type="warning" message="This enquiry is closed." closable onClose={() => setParams({})} />}
      <DataTable<QuotationDto>
        title="Quotations"
        path="/sales/quotations"
        queryKey={qKey}
        filters={[statusFilter(QuotationStatus)]}
        searchPlaceholder="Search number or notes"
        onRowClick={(r) => setOpenId(r.id)}
        columns={[
          { key: 'docNo', title: 'Number', render: (r) => (r.version > 1 ? `${r.docNo} v${r.version}` : r.docNo), exportValue: (r) => `${r.docNo} v${r.version}` },
          { key: 'quotationDate', title: 'Date', render: (r) => formatDate(r.quotationDate), exportValue: (r) => formatDate(r.quotationDate) },
          { key: 'customerCode', title: 'Customer', render: (r) => `${r.customerCode} — ${r.customerName}`, exportValue: (r) => `${r.customerCode} — ${r.customerName}` },
          { key: 'validUntil', title: 'Valid until', render: (r) => formatDate(r.validUntil), exportValue: (r) => formatDate(r.validUntil) },
          { key: 'totalAmount', title: 'Total', render: (r) => `${r.currency} ${formatDecimal(r.totalAmount)}`, exportValue: (r) => r.totalAmount, exportFormat: 'money' },
          { key: 'maxDiscountPercent', title: 'Max discount', render: (r) => `${formatDecimal(r.maxDiscountPercent, 2)}%`, exportValue: (r) => r.maxDiscountPercent },
          {
            key: 'status',
            title: 'Status',
            render: (r) => (
              <Space size={4}>
                <StatusTag status={r.status} />
                {r.supersededById && <Tag>Replaced</Tag>}
              </Space>
            ),
          },
        ]}
      />
      {editing && (
        <QuotationEditor
          quote={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async (id) => {
            await refresh();
            setOpenId(id);
          }}
        />
      )}
      {enquiryId && enquiry.data?.status === 'OPEN' && !editing && <QuotationEditor
        quote={null} enquiry={enquiry.data} onClose={() => setParams({})}
        onSaved={async (id) => {
          await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ['sales', 'enquiries'] })]);
          setOpenId(id);
        }} />}
      {openId && <QuotationDrawer id={openId} onClose={() => setOpenId(null)} onOpen={setOpenId} onEdit={(q) => setEditing(q)} onChanged={refresh} />}
    </>
  );
}

// Owner 03-12 (0070): toll products are quoted per 1,000 units (the order takes price ÷ 1000); own products per unit.
type EditLine = { key: number; itemId?: string; uomId?: string; qty: string; unitPrice: string; per1000: boolean; costSheet: CostSheet; gaps?: CostGap[]; notes?: string | null };
const emptySheet = (): CostSheet => ({ rmCost: '0', pmCost: '0', conversionCost: '0', overheadCost: '0', margin: '0', rmSource: 'MANUAL', pmSource: 'MANUAL' });

const GAP_TEXT: Record<CostGap['code'], string> = {
  NO_APPROVED_FORMULA: 'the product has no approved formula',
  CURRENCY_NOT_PKR: 'lot costs are in PKR; enter the cost in this currency by hand',
  UNIT_NOT_CONVERTIBLE: 'no unit conversion',
  NO_RECEIPT_COST: 'never received (no lot cost)',
  NO_MATERIALS: 'the formula has no materials of this kind',
};
/** One line per gap, e.g. "PM: PM-CARTON — never received (no lot cost)". */
function gapText(gaps: CostGap[], bucket?: 'RM' | 'PM'): string[] {
  return gaps
    .filter((g) => !bucket || !g.bucket || g.bucket === bucket)
    .map((g) => `${g.bucket ? `${g.bucket}: ` : ''}${g.itemCode ? `${g.itemCode} — ` : ''}${GAP_TEXT[g.code]}`);
}

function QuotationEditor({ quote, enquiry, onClose, onSaved }: { quote: QuotationDto | null; enquiry?: EnquiryDto; onClose(): void; onSaved(id: string): Promise<void> }) {
  const [customerId, setCustomerId] = useState<string | undefined>(quote?.customerId ?? enquiry?.customerId);
  const [validUntil, setValidUntil] = useState<string>(quote?.validUntil ?? dayjs(companyToday()).add(30, 'day').format('YYYY-MM-DD'));
  const [currency, setCurrency] = useState<string>(quote?.currency ?? 'PKR');
  const [notes, setNotes] = useState<string>(quote?.notes ?? '');
  const [lines, setLines] = useState<EditLine[]>(() =>
    enquiry ? [{ key: 0, itemId: enquiry.itemId, uomId: enquiry.uomId, qty: enquiry.qty, unitPrice: '', per1000: false, costSheet: emptySheet(), notes: `${enquiry.strength} · ${enquiry.pack}` }]
      : (quote?.lines ?? []).map((l, i) => ({ key: i, itemId: l.itemId, uomId: l.uomId, qty: l.qty, unitPrice: l.pricePer1000 ?? l.unitPrice, per1000: l.pricePer1000 !== null, costSheet: l.costSheet, gaps: l.costGaps, notes: l.notes })),
  );
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const fixedParty = !!quote?.supersedesId; // a new version keeps customer and currency
  const update = (key: number, patch: Partial<EditLine>) => setLines((cur) => cur.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  /** RM / PM from the formula; a bucket that cannot be computed is left blank and marked. */
  const fillFromFormula = async (l: EditLine) => {
    if (!l.itemId || !l.uomId) return;
    try {
      const params = new URLSearchParams({ itemId: l.itemId, uomId: l.uomId, currency });
      const fc = await api<FormulaCostDto>(`/sales/formula-cost?${params.toString()}`);
      update(l.key, {
        gaps: fc.gaps,
        costSheet: {
          ...l.costSheet,
          rmCost: fc.rmCost ?? '',
          rmSource: fc.rmCost === null ? 'MANUAL' : 'FORMULA_COST',
          pmCost: fc.pmCost ?? '',
          pmSource: fc.pmCost === null ? 'MANUAL' : 'FORMULA_COST',
        },
      });
    } catch (err) {
      setErrors([errorText(err)]);
    }
  };

  const save = async () => {
    const body = {
      ...(enquiry && { enquiryId: enquiry.id }),
      customerId,
      validUntil,
      currency,
      notes: notes || null,
      lines: lines.map(({ key: _k, gaps: _g, per1000, unitPrice, ...l }) => ({ ...l, ...(per1000 ? { pricePer1000: unitPrice } : { unitPrice }), notes: l.notes || null })),
    };
    const parsed = quote ? UpdateQuotationRequest.safeParse(body) : CreateQuotationRequest.safeParse(body);
    if (!parsed.success) return setErrors(issues(parsed.error));
    setBusy(true);
    setErrors([]);
    try {
      const saved = await api<QuotationDto>(quote ? `/sales/quotations/${quote.id}` : '/sales/quotations', { method: quote ? 'PATCH' : 'POST', body: parsed.data });
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setErrors([errorText(err)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      title={quote ? `Edit ${quote.docNo}${quote.version > 1 ? ` v${quote.version}` : ''}` : 'New quotation'}
      width={1250}
      okText="Save"
      onOk={() => void save()}
      confirmLoading={busy}
      onCancel={onClose}
      maskClosable={false}
    >
      {errors.length > 0 && <Alert type="error" showIcon style={{ marginBottom: 12 }} message={errors.map((e, i) => <div key={i}>{e}</div>)} />}
      <Space wrap style={{ marginBottom: 12 }}>
        <div style={{ width: 340 }}>
          <RefSelect path="/master/customers" params={{ status: 'ACTIVE' }} value={customerId} onChange={setCustomerId} disabled={fixedParty || !!enquiry} placeholder="Customer" aria-label="Customer" />
        </div>
        <DatePicker
          aria-label="Valid until"
          format="DD-MM-YYYY"
          value={dayjs(validUntil)}
          onChange={(d) => d && setValidUntil(toBusinessDate(d))}
          placeholder="Valid until"
        />
        <Select aria-label="Currency" value={currency} onChange={setCurrency} disabled={fixedParty} style={{ width: 100 }} options={['PKR', 'USD', 'EUR', 'GBP'].map((c) => ({ value: c, label: c }))} />
      </Space>
      <Input.TextArea aria-label="Notes" placeholder="Notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} style={{ marginBottom: 12 }} />
      <Typography.Text type="secondary">Cost sheet: amounts per 1,000 of the line’s unit, in {currency}.</Typography.Text>
      <Table<EditLine>
        rowKey="key"
        size="small"
        pagination={false}
        dataSource={lines}
        scroll={{ x: 1200 }}
        columns={[
          { title: '#', width: 36, render: (_, __, i) => i + 1 },
          {
            title: 'Product',
            width: 240,
            render: (_, l) => <RefSelect path="/master/items" params={{ status: 'ACTIVE', type: 'FG' }} value={l.itemId} onChange={(v) => update(l.key, { itemId: v })} disabled={!!enquiry} aria-label="Product" />,
          },
          { title: 'Unit', width: 120, render: (_, l) => <RefSelect path="/master/uoms" value={l.uomId} onChange={(v) => update(l.key, { uomId: v })} disabled={!!enquiry} aria-label="Unit" /> },
          { title: 'Quantity', width: 110, render: (_, l) => <Input aria-label="Quantity" inputMode="decimal" value={l.qty} onChange={(e) => update(l.key, { qty: e.target.value.trim() })} disabled={!!enquiry} /> },
          {
            title: 'Formula',
            width: 60,
            render: (_, l) => (
              <Tooltip title="Fill RM and PM from the approved formula × latest lot costs (incl. landed cost)">
                <Button aria-label="Fill RM and PM from the formula" icon={<CalculatorOutlined />} disabled={!l.itemId || !l.uomId} onClick={() => void fillFromFormula(l)} />
              </Tooltip>
            ),
          },
          ...SHEET_FIELDS.map(([field, label]) => {
            // RM / PM: typing a figure makes it a manual override; the formula figure stays on the line.
            const source = field === 'rmCost' ? 'rmSource' : field === 'pmCost' ? 'pmSource' : null;
            const bucket = field === 'rmCost' ? 'RM' : field === 'pmCost' ? 'PM' : null;
            return {
              title: `${label} /1,000`,
              width: 115,
              render: (_: unknown, l: EditLine) => {
                const missing = bucket && l.gaps ? gapText(l.gaps, bucket) : [];
                return (
                  <>
                    <Input
                      aria-label={`${label} per 1,000`}
                      inputMode="decimal"
                      value={l.costSheet[field]}
                      onChange={(e) =>
                        update(l.key, { costSheet: { ...l.costSheet, [field]: e.target.value.trim(), ...(source ? { [source]: 'MANUAL' } : {}) } })
                      }
                    />
                    {source && l.costSheet[source] === 'FORMULA_COST' && <Tag color="blue">Formula</Tag>}
                    {missing.length > 0 && (
                      <Tooltip title={missing.map((m) => <div key={m}>{m}</div>)}>
                        <Tag color="orange">Not from formula</Tag>
                      </Tooltip>
                    )}
                  </>
                );
              },
            };
          }),
          {
            title: 'Quoted price',
            width: 170,
            render: (_, l) => (
              <Space.Compact>
                <Input aria-label={l.per1000 ? 'Price per 1,000' : 'Unit price'} inputMode="decimal" value={l.unitPrice} onChange={(e) => update(l.key, { unitPrice: e.target.value.trim() })} />
                <Select aria-label="Price basis" style={{ width: 90 }} value={l.per1000 ? 'K' : 'U'} onChange={(v) => update(l.key, { per1000: v === 'K' })}
                  options={[{ value: 'U', label: '/unit' }, { value: 'K', label: '/1,000' }]} />
              </Space.Compact>
            ),
          },
          { title: '', width: 40, render: (_, l) => !enquiry && <Button type="text" danger aria-label="Remove line" icon={<DeleteOutlined />} onClick={() => setLines((cur) => cur.filter((x) => x.key !== l.key))} /> },
        ]}
      />
      {!enquiry && <Button
        icon={<PlusOutlined />}
        style={{ marginTop: 8 }}
        onClick={() => setLines((cur) => [...cur, { key: Math.max(0, ...cur.map((l) => l.key)) + 1, qty: '', unitPrice: '', per1000: false, costSheet: emptySheet() }])}
      >
        Add line
      </Button>}
    </Modal>
  );
}

function QuotationDrawer({
  id,
  onClose,
  onOpen,
  onEdit,
  onChanged,
}: {
  id: string;
  onClose(): void;
  onOpen(id: string): void;
  onEdit(q: QuotationDto): void;
  onChanged(): Promise<void>;
}) {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: [...qKey, 'detail', id], queryFn: () => api<QuotationDto>(`/sales/quotations/${id}`) });
  const [asking, setAsking] = useState<'lost' | 'revise' | null>(null);
  const q = detail.data;
  const manage = can('sales.quotation.manage');
  const latest = q ? !q.supersededById : false;
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: [...qKey, 'detail', id] });
    await onChanged();
  };
  const act = (action: 'submit' | 'send' | 'accept', title: string, content: string, done: string) =>
    modal.confirm({
      title,
      content,
      okText: 'Confirm',
      onOk: async () => {
        try {
          await api(`/sales/quotations/${id}/${action}`, { method: 'POST', idempotencyKey: newIdempotencyKey() });
          void message.success(done);
          await reload();
        } catch (err) {
          void message.error(errorText(err));
        }
      },
    });
  return (
    <Drawer
      open
      onClose={onClose}
      width={1150}
      title={q ? `Quotation ${q.docNo}${q.version > 1 ? ` v${q.version}` : ''}` : 'Quotation'}
      extra={
        q &&
        manage &&
        latest && (
          <Space>
            {q.status === 'DRAFT' && <Button onClick={() => onEdit(q)}>Edit</Button>}
            {q.status === 'DRAFT' && (
              <Button type="primary" onClick={() => act('submit', 'Submit for approval?', 'It is dated today and re-priced (list price, MRP); it is locked while approved.', 'Submitted; it waits in the approvers’ inbox')}>
                Submit for approval
              </Button>
            )}
            {q.status === 'APPROVED' && <Button type="primary" onClick={() => act('send', 'Mark as sent to the customer?', 'Only while the quotation is valid.', 'Marked as sent')}>Mark sent</Button>}
            {q.status === 'SENT' && <Button type="primary" onClick={() => act('accept', 'Customer accepted?', 'Only while the quotation is valid.', 'Marked as accepted')}>Mark accepted</Button>}
            {['APPROVED', 'SENT'].includes(q.status) && <Button onClick={() => setAsking('revise')}>Revise (new version)</Button>}
            {['APPROVED', 'SENT'].includes(q.status) && <Button danger onClick={() => setAsking('lost')}>Mark lost</Button>}
          </Space>
        )
      }
    >
      {q && (
        <>
          {q.supersededById && (
            <Alert style={{ marginBottom: 12 }} type="warning" showIcon message="Replaced by a newer version" action={<Button size="small" onClick={() => onOpen(q.supersededById!)}>Open it</Button>} />
          )}
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Customer">{q.customerCode} — {q.customerName}</Descriptions.Item>
            <Descriptions.Item label="Status"><StatusTag status={q.status} /></Descriptions.Item>
            <Descriptions.Item label="Date">{formatDate(q.quotationDate)}</Descriptions.Item>
            <Descriptions.Item label="Valid until">{formatDate(q.validUntil)}</Descriptions.Item>
            <Descriptions.Item label="Total">{q.currency} {formatDecimal(q.totalAmount)}</Descriptions.Item>
            <Descriptions.Item label="Largest discount (approval)">{formatDecimal(q.maxDiscountPercent, 4)}%</Descriptions.Item>
            <Descriptions.Item label="Created by">{q.createdByName}</Descriptions.Item>
            <Descriptions.Item label="Version">
              {q.version}
              {q.supersedesId && (
                <Button type="link" size="small" onClick={() => onOpen(q.supersedesId!)}>
                  previous
                </Button>
              )}
              {q.revisionReason && ` — ${q.revisionReason}`}
            </Descriptions.Item>
            {q.notes && <Descriptions.Item label="Notes" span={2}>{q.notes}</Descriptions.Item>}
          </Descriptions>
          {q.status === 'PENDING_APPROVAL' && <Alert style={{ marginTop: 12 }} type="info" showIcon message="Waiting for approval (My approvals). The creator and submitter cannot approve it." />}
          {q.belowCost && (
            <Alert
              style={{ marginTop: 12 }}
              type="warning"
              showIcon
              message="A line is priced below its cost sheet: the Finance Manager approves this quotation too, whatever the discount."
            />
          )}
          <Typography.Title level={5} style={{ marginTop: 16 }}>Lines and cost sheet (per 1,000)</Typography.Title>
          <Table<QuotationLineDto>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={q.lines}
            scroll={{ x: 1100 }}
            columns={[
              { title: '#', dataIndex: 'lineNo', width: 40 },
              { title: 'Product', render: (_, l) => `${l.itemCode} — ${l.itemName}` },
              { title: 'Quantity', render: (_, l) => `${formatDecimal(l.qty, 4)} ${l.uomCode}` },
              ...SHEET_FIELDS.map(([field, label]) => ({
                title: label,
                render: (_: unknown, l: QuotationLineDto) => {
                  const bucket = field === 'rmCost' ? 'RM' : field === 'pmCost' ? 'PM' : null;
                  if (!bucket) return formatDecimal(l.costSheet[field]);
                  const fromFormula = (bucket === 'RM' ? l.costSheet.rmSource : l.costSheet.pmSource) === 'FORMULA_COST';
                  const computed = bucket === 'RM' ? l.rmFormulaCost : l.pmFormulaCost;
                  const missing = gapText(l.costGaps, bucket);
                  return (
                    <Space size={4} wrap>
                      {formatDecimal(l.costSheet[field])}
                      {fromFormula ? (
                        <Tag color="blue">Formula</Tag>
                      ) : (
                        <Tooltip title={computed !== null ? `Formula cost: ${formatDecimal(computed)}` : missing.map((m) => <div key={m}>{m}</div>)}>
                          <Tag color={computed !== null ? 'gold' : 'orange'}>{computed !== null ? 'Manual' : 'Manual, no formula cost'}</Tag>
                        </Tooltip>
                      )}
                    </Space>
                  );
                },
              })),
              { title: 'Cost /1,000', render: (_, l) => formatDecimal(l.costPer1000) },
              { title: 'Sheet price', render: (_, l) => formatRate(l.sheetPrice) },
              { title: 'List price', render: (_, l) => (l.listPrice ? <Tooltip title={l.priceListCode}>{formatRate(l.listPrice)}</Tooltip> : '—') },
              {
                title: 'Quoted',
                render: (_, l) => (
                  <Space size={4}>
                    {formatRate(l.unitPrice)}
                    {l.pricePer1000 !== null && <Tag>{formatDecimal(l.pricePer1000, 3)} /1,000</Tag>}
                    {l.belowCost && <Tag color="red">Below cost</Tag>}
                  </Space>
                ),
              },
              { title: 'Discount', render: (_, l) => `${formatDecimal(l.discountPercent, 4)}%` },
              { title: 'Amount', render: (_, l) => formatDecimal(l.lineAmount) },
              {
                title: 'MRP',
                render: (_, l) =>
                  l.mrp ? formatRate(l.mrp) : l.mrpWarning ? <Tag color="orange">{l.mrpWarning === 'MRP_MISSING' ? 'No MRP' : 'MRP unit?'}</Tag> : '—',
              },
            ]}
          />
          <ReasonModal
            open={asking !== null}
            title={asking === 'lost' ? `Mark ${q.docNo} lost` : `Revise ${q.docNo}`}
            text={asking === 'lost' ? 'Why was it lost?' : 'A new DRAFT version is made with the same lines; this version moves no more.'}
            reasonRequired
            okText={asking === 'lost' ? 'Mark lost' : 'Make new version'}
            danger={asking === 'lost'}
            onCancel={() => setAsking(null)}
            onSubmit={async (reason) => {
              const res = await api<QuotationDto>(`/sales/quotations/${id}/${asking === 'lost' ? 'lost' : 'revise'}`, {
                method: 'POST',
                body: { reason },
                idempotencyKey: newIdempotencyKey(),
              });
              const revised = asking === 'revise';
              setAsking(null);
              await reload();
              if (revised) onOpen(res.id);
            }}
          />
        </>
      )}
    </Drawer>
  );
}
