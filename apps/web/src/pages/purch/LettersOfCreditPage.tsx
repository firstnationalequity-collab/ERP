// Letters of credit (owner 2026-12-04, PRC-05; 0090). The Accountant records the LC the bank issued for an import
// vendor, then posts each bank advice: margin deposit, bank charges, retirement and margin refund, each with its
// journal. The vendor payment that settles the vendor's invoices names the LC and credits LC retirement clearing.
// A Finance Manager reverses a posting with an e-signature.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, InputNumber, Modal, Select, Space, Table, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LcPostingKind, LcPostingRequest, LcRequest, LcStatus, type LcDto, type LcPostingDto, type Page } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable, statusFilter } from '../../components/DataTable';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { ESignModal } from '../../components/ESignModal';
import { RefSelect } from '../../components/RefSelect';
import { StatusTag } from '../../components/StatusTag';
import { useDocumentId } from '../../lib/useDocumentId';
import { companyToday, formatDate, formatDecimal, toBusinessDate } from '../../lib/format';

export const lcsKey = ['purch', 'lcs'];

const KIND_LABEL: Record<LcPostingKind, string> = {
  MARGIN_DEPOSIT: 'Margin deposit',
  BANK_CHARGE: 'Bank charges',
  RETIREMENT: 'Retirement',
  MARGIN_REFUND: 'Margin refund',
};
const KIND_HELP: Record<LcPostingKind, string> = {
  MARGIN_DEPOSIT: 'Dr LC margin deposits · Cr Bank',
  BANK_CHARGE: 'Dr LC bank charges · Cr Bank',
  RETIREMENT: 'Dr LC retirement clearing (amount) · Cr LC margin deposits (margin applied) · Cr Bank (the rest)',
  MARGIN_REFUND: 'Dr Bank · Cr LC margin deposits',
};

export function LettersOfCreditPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [openId, setOpenId] = useDocumentId();
  const [adding, setAdding] = useState(false);
  const reload = () => qc.invalidateQueries({ queryKey: lcsKey });
  return (
    <>
      <PageHeader title="Letters of credit">
        The LCs the bank issued for import vendors, with their margin, bank charges and retirements from the bank's advices. The vendor payment that settles the vendor's
        invoices names the LC and clears what the bank retired.
      </PageHeader>
      <DataTable<LcDto>
        title="Letters of credit"
        path="/purch/lcs"
        queryKey={lcsKey}
        filters={[statusFilter(LcStatus)]}
        searchPlaceholder="Search number, LC number or bank"
        toolbar={can('fin.lc.manage') ? <Button type="primary" onClick={() => setAdding(true)}>New LC</Button> : undefined}
        onRowClick={(r) => setOpenId(r.id)}
        columns={[
          { key: 'docNo', title: 'Number' },
          { key: 'lcNo', title: 'Bank LC no.' },
          { key: 'bankName', title: 'Bank' },
          { key: 'vendorName', title: 'Vendor', render: (r) => `${r.vendorCode} — ${r.vendorName}`, exportValue: (r) => r.vendorCode },
          { key: 'lcAmount', title: 'LC amount', render: (r) => `${r.currency} ${formatDecimal(r.lcAmount)}`, exportValue: (r) => r.lcAmount, exportFormat: 'money' },
          { key: 'expiryDate', title: 'Expiry', render: (r) => formatDate(r.expiryDate), exportValue: (r) => formatDate(r.expiryDate) },
          { key: 'marginBalance', title: 'Margin held (PKR)', render: (r) => formatDecimal(r.marginBalance), exportValue: (r) => r.marginBalance, exportFormat: 'money' },
          { key: 'unsettled', title: 'Retired, not settled (PKR)', render: (r) => formatDecimal(r.unsettled), exportValue: (r) => r.unsettled, exportFormat: 'money' },
          { key: 'status', title: 'Status', render: (r) => <StatusTag status={r.status} /> },
        ]}
      />
      {adding && <LcEditor lc={null} onClose={() => setAdding(false)} onSaved={async (id) => { await reload(); setOpenId(id); }} />}
      {openId && <LcDrawer id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

function LcEditor({ lc, onClose, onSaved }: { lc: LcDto | null; onClose(): void; onSaved(id: string): Promise<unknown> }) {
  const [v, setV] = useState({
    lcNo: lc?.lcNo ?? '',
    bankName: lc?.bankName ?? '',
    vendorId: lc?.vendorId,
    poId: lc?.poId ?? undefined,
    currency: lc?.currency ?? 'USD',
    lcAmount: lc?.lcAmount ?? '',
    issueDate: lc?.issueDate ?? companyToday(),
    expiryDate: lc?.expiryDate ?? dayjs(companyToday()).add(90, 'day').format('YYYY-MM-DD'),
    notes: lc?.notes ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const parsed = LcRequest.safeParse({ ...v, poId: v.poId ?? null, notes: v.notes || null });
    if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('; '));
    setBusy(true);
    try {
      const saved = await api<LcDto>(lc ? `/purch/lcs/${lc.id}` : '/purch/lcs', { method: lc ? 'PATCH' : 'POST', body: parsed.data, ...(lc ? {} : { idempotencyKey: newIdempotencyKey() }) });
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open width={720} title={lc ? `Edit ${lc.docNo}` : 'New letter of credit'} okText="Save draft" confirmLoading={busy} onOk={save} onCancel={onClose}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}
        <Space wrap>
          <Input aria-label="Bank LC number" placeholder="Bank LC number" value={v.lcNo} onChange={(e) => setV({ ...v, lcNo: e.target.value })} style={{ width: 220 }} />
          <Input aria-label="Bank" placeholder="Issuing bank" value={v.bankName} onChange={(e) => setV({ ...v, bankName: e.target.value })} style={{ width: 300 }} />
        </Space>
        <RefSelect path="/master/vendors" params={{ status: 'ACTIVE' }} aria-label="Vendor" placeholder="Import vendor (beneficiary)" value={v.vendorId} onChange={(id) => setV({ ...v, vendorId: id, poId: undefined })} />
        <RefSelect path="/purch/orders" params={v.vendorId ? { vendorId: v.vendorId } : {}} aria-label="Purchase order" placeholder="Import PO (optional, same vendor and currency)" value={v.poId} onChange={(id) => setV({ ...v, poId: id })} />
        <Space wrap>
          <Input aria-label="Currency" value={v.currency} maxLength={3} onChange={(e) => setV({ ...v, currency: e.target.value.toUpperCase() })} style={{ width: 80 }} />
          <InputNumber<string> aria-label="LC amount" placeholder={`LC amount (${v.currency})`} stringMode min="0" precision={2} value={v.lcAmount || null} onChange={(a) => setV({ ...v, lcAmount: a ?? '' })} style={{ width: 200 }} />
          <DatePicker aria-label="Issue date" format="DD-MM-YYYY" value={dayjs(v.issueDate)} onChange={(d) => d && setV({ ...v, issueDate: toBusinessDate(d) })} />
          <DatePicker aria-label="Expiry date" format="DD-MM-YYYY" value={dayjs(v.expiryDate)} onChange={(d) => d && setV({ ...v, expiryDate: toBusinessDate(d) })} />
        </Space>
        <Typography.Text type="secondary">An LC is in the vendor's foreign currency. Its terms are fixed once it is marked open.</Typography.Text>
        <Input.TextArea rows={2} aria-label="Notes" placeholder="Notes" value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} />
      </Space>
    </Modal>
  );
}

function AdviceModal({ lc, onClose, onSaved }: { lc: LcDto; onClose(): void; onSaved(): Promise<unknown> }) {
  const [v, setV] = useState({ kind: 'MARGIN_DEPOSIT' as LcPostingKind, postingDate: companyToday(), amount: '', marginApplied: '', foreignAmount: '', reference: '', notes: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const retirement = v.kind === 'RETIREMENT';
  const save = async () => {
    const parsed = LcPostingRequest.safeParse({
      kind: v.kind,
      postingDate: v.postingDate,
      amount: v.amount,
      ...(retirement && v.marginApplied ? { marginApplied: v.marginApplied } : {}),
      ...(retirement ? { foreignAmount: v.foreignAmount } : {}),
      reference: v.reference,
      notes: v.notes || null,
    });
    if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('; '));
    setBusy(true);
    try {
      await api(`/purch/lcs/${lc.id}/postings`, { method: 'POST', body: parsed.data, idempotencyKey: newIdempotencyKey() });
      await onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open width={680} title={`Post a bank advice on ${lc.docNo}`} okText="Post" confirmLoading={busy} onOk={save} onCancel={onClose}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}
        <Select aria-label="Advice" value={v.kind} onChange={(k) => setV({ ...v, kind: k })} options={LcPostingKind.map((k) => ({ value: k, label: KIND_LABEL[k] }))} style={{ width: 240 }} />
        <Typography.Text type="secondary">{KIND_HELP[v.kind]}</Typography.Text>
        <Space wrap>
          <DatePicker aria-label="Advice date" format="DD-MM-YYYY" value={dayjs(v.postingDate)} onChange={(d) => d && setV({ ...v, postingDate: toBusinessDate(d) })} />
          <InputNumber<string> aria-label="Amount" placeholder={retirement ? 'Amount retired (PKR)' : 'Amount (PKR)'} stringMode min="0" precision={2} value={v.amount || null} onChange={(a) => setV({ ...v, amount: a ?? '' })} style={{ width: 200 }} />
          <Input aria-label="Reference" placeholder="Bank advice no." value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} style={{ width: 200 }} />
        </Space>
        {retirement && (
          <Space wrap>
            <InputNumber<string> aria-label="Margin applied" placeholder={`From the margin (held ${formatDecimal(lc.marginBalance)})`} stringMode min="0" precision={2} value={v.marginApplied || null} onChange={(a) => setV({ ...v, marginApplied: a ?? '' })} style={{ width: 280 }} />
            <InputNumber<string> aria-label="Bill retired" placeholder={`Bill retired (${lc.currency})`} stringMode min="0" precision={2} value={v.foreignAmount || null} onChange={(a) => setV({ ...v, foreignAmount: a ?? '' })} style={{ width: 200 }} />
          </Space>
        )}
        <Input.TextArea rows={2} aria-label="Notes" placeholder="Notes" value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} />
        <Typography.Text type="secondary">Posted on the advice date (an open period). A posting cannot be changed; a Finance Manager can reverse it.</Typography.Text>
      </Space>
    </Modal>
  );
}

function LcDrawer({ id, onClose, onChanged }: { id: string; onClose(): void; onChanged(): Promise<unknown> }) {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [advice, setAdvice] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [reversing, setReversing] = useState<LcPostingDto | null>(null);
  const detail = useQuery({ queryKey: [...lcsKey, 'detail', id], queryFn: () => api<LcDto>(`/purch/lcs/${id}`) });
  const lc = detail.data;
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: [...lcsKey, 'detail', id] });
    await onChanged();
  };
  const manage = can('fin.lc.manage');
  const act = (action: 'open' | 'close', title: string, content: string) =>
    modal.confirm({
      title,
      content,
      okText: action === 'open' ? 'Mark open' : 'Close LC',
      onOk: async () => {
        try {
          await api(`/purch/lcs/${id}/${action}`, { method: 'POST', idempotencyKey: newIdempotencyKey() });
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
      width={980}
      title={lc ? `Letter of credit ${lc.docNo}` : 'Letter of credit'}
      extra={
        lc && (
          <Space>
            {manage && lc.status === 'DRAFT' && <Button onClick={() => setEditing(true)}>Edit</Button>}
            {manage && lc.status === 'DRAFT' && <Button danger onClick={() => setCancelling(true)}>Cancel</Button>}
            {manage && lc.status === 'DRAFT' && (
              <Button type="primary" onClick={() => act('open', `Mark ${lc.docNo} open?`, 'The bank has issued the LC. Its terms are fixed from now on and bank advices can be posted.')}>Mark open</Button>
            )}
            {manage && lc.status === 'OPEN' && <Button type="primary" onClick={() => setAdvice(true)}>Post bank advice</Button>}
            {manage && lc.status === 'OPEN' && (
              <Button onClick={() => act('close', `Close ${lc.docNo}?`, 'Only when no margin is held and every retirement is settled by a vendor payment. Nothing more can be posted on it.')}>Close LC</Button>
            )}
          </Space>
        )
      }
    >
      {lc && (
        <>
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Bank LC no.">{lc.lcNo}</Descriptions.Item>
            <Descriptions.Item label="Status"><StatusTag status={lc.status} /></Descriptions.Item>
            <Descriptions.Item label="Bank">{lc.bankName}</Descriptions.Item>
            <Descriptions.Item label="Vendor">{lc.vendorCode} — {lc.vendorName}</Descriptions.Item>
            <Descriptions.Item label="Purchase order">{lc.poDocNo ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="LC amount">{lc.currency} {formatDecimal(lc.lcAmount)}</Descriptions.Item>
            <Descriptions.Item label="Issued">{formatDate(lc.issueDate)}</Descriptions.Item>
            <Descriptions.Item label="Expiry">{formatDate(lc.expiryDate)}</Descriptions.Item>
            <Descriptions.Item label="Margin held (PKR)">{formatDecimal(lc.marginBalance)}</Descriptions.Item>
            <Descriptions.Item label="Bank charges (PKR)">{formatDecimal(lc.bankCharges)}</Descriptions.Item>
            <Descriptions.Item label="Retired">{formatDecimal(lc.retired)} PKR · {lc.currency} {formatDecimal(lc.retiredForeign)}</Descriptions.Item>
            <Descriptions.Item label="Settled by payments (PKR)">{formatDecimal(lc.settled)} (open {formatDecimal(lc.unsettled)})</Descriptions.Item>
            {lc.notes && <Descriptions.Item label="Notes" span={2}>{lc.notes}</Descriptions.Item>}
          </Descriptions>
          {lc.status === 'OPEN' && Number(lc.unsettled) > 0 && (
            <Alert style={{ marginTop: 12 }} type="info" showIcon message="The bank retired bills not yet settled: draft a vendor payment of the vendor's invoices that names this LC." />
          )}
          <Typography.Title level={5} style={{ marginTop: 16 }}>Bank advices</Typography.Title>
          <Table<LcPostingDto>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={lc.postings}
            locale={{ emptyText: 'Nothing posted yet' }}
            columns={[
              { title: 'Date', render: (_, p) => formatDate(p.postingDate) },
              { title: 'Advice', render: (_, p) => KIND_LABEL[p.kind] },
              { title: 'Reference', dataIndex: 'reference' },
              { title: 'Amount (PKR)', render: (_, p) => formatDecimal(p.amount) },
              { title: 'From margin', render: (_, p) => (p.kind === 'RETIREMENT' ? formatDecimal(p.marginApplied) : '—') },
              { title: 'Bill retired', render: (_, p) => (p.foreignAmount ? `${lc.currency} ${formatDecimal(p.foreignAmount)}` : '—') },
              { title: 'Journal', dataIndex: 'journalDocNo' },
              { title: 'By', dataIndex: 'createdByName' },
              {
                title: 'Status',
                render: (_, p) => (
                  <>
                    <StatusTag status={p.status} />
                    {p.status === 'REVERSED' && <div style={{ fontSize: 12 }}>{formatDate(p.reversalDate)} by {p.reversedByName}: {p.reversalReason}</div>}
                  </>
                ),
              },
              ...(can('fin.lc.reverse')
                ? [{ title: '', render: (_: unknown, p: LcPostingDto) => (p.status === 'POSTED' ? <Button size="small" danger onClick={() => setReversing(p)}>Reverse</Button> : null) }]
                : []),
            ]}
          />
        </>
      )}
      {editing && lc && <LcEditor lc={lc} onClose={() => setEditing(false)} onSaved={reload} />}
      {advice && lc && <AdviceModal lc={lc} onClose={() => setAdvice(false)} onSaved={reload} />}
      <ReasonModal
        open={cancelling}
        title={`Cancel ${lc?.docNo ?? ''}?`}
        text="Nothing was posted on it. The LC stays on record as CANCELLED."
        reasonRequired
        danger
        okText="Cancel LC"
        onCancel={() => setCancelling(false)}
        onSubmit={async (reason) => {
          await api(`/purch/lcs/${id}/cancel`, { method: 'POST', body: { reason }, idempotencyKey: newIdempotencyKey() });
          setCancelling(false);
          await reload();
        }}
      />
      <ESignModal
        open={!!reversing}
        title={`Reverse the ${reversing ? KIND_LABEL[reversing.kind].toLowerCase() : ''} ${reversing?.reference ?? ''}`}
        meaning="REVERSED"
        summary={`Mirrors journal ${reversing?.journalDocNo ?? ''} (${reversing ? formatDecimal(reversing.amount) : ''} PKR) today. A deposit the bank already used, or a retirement already settled by a payment, cannot be reversed.`}
        okText="Reverse"
        onCancel={() => setReversing(null)}
        onSubmit={async (r) => {
          await api(`/purch/lcs/${id}/postings/${reversing!.id}/reverse`, { method: 'POST', body: { signature: r.signature }, idempotencyKey: newIdempotencyKey() });
          void message.success('Posting reversed');
          setReversing(null);
          await reload();
        }}
      />
    </Drawer>
  );
}

/** For the payment and landed-cost forms: the vendor's LCs. */
export function LcSelect({ vendorId, statuses, value, onChange }: { vendorId?: string; statuses: LcStatus[]; value?: string | null; onChange(id: string | null): void }) {
  const list = useQuery({
    queryKey: [...lcsKey, 'select', vendorId ?? 'all'],
    queryFn: () => api<Page<LcDto>>(`/purch/lcs?pageSize=200${vendorId ? `&vendorId=${vendorId}` : ''}`),
  });
  const options = (list.data?.items ?? [])
    .filter((l) => statuses.includes(l.status) || l.id === value)
    .map((l) => ({ value: l.id, label: `${l.docNo} · ${l.lcNo} (${l.bankName}, ${l.currency} ${formatDecimal(l.lcAmount)})` }));
  return (
    <Select
      allowClear
      aria-label="Letter of credit"
      placeholder="Letter of credit (when paid under one)"
      loading={list.isFetching}
      value={value ?? undefined}
      onChange={(v: string | undefined) => onChange(v ?? null)}
      options={options}
      style={{ width: '100%' }}
    />
  );
}
