// Controlled substances (API-06, owner 2026-12-05; 0109): annual quota per controlled item (QA Manager), the quota
// report (quota, received, open orders, remaining) and the register of receipts, issues and balance per lot, read from
// the stock ledger. Purchase orders and receipts over the remaining quota are refused by the system.
import { useState } from 'react';
import { Alert, App, Button, Card, Input, InputNumber, Modal, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ControlledItemDto,
  ControlledQuotaDto,
  ControlledQuotaReportRow,
  ControlledRegisterDto,
  ControlledRegisterLot,
} from '@albert/shared';
import { api, errorText } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { PageHeader } from '../../components/PageHeader';
import { companyToday, formatDate, formatDateTime, formatDecimal } from '../../lib/format';

const qty = (v: string | null) => (v === null ? '—' : formatDecimal(v, 4));

type QuotaForm = { id?: string; itemId: string; quotaYear: number; quotaQty: string; authorityRef: string; notes: string };

export function ControlledSubstancesPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const today = companyToday();
  const thisYear = Number(today.slice(0, 4));
  const manage = can('qa.controlled.manage');
  const seesReport = can('purch.view') || can('qa.view') || can('inv.stock.view');
  const seesRegister = can('inv.stock.view') || can('qa.view');
  const [year, setYear] = useState(thisYear);
  const [form, setForm] = useState<QuotaForm | null>(null);
  const [itemId, setItemId] = useState<string | undefined>();
  const [from, setFrom] = useState(`${thisYear}-01-01`);
  const [to, setTo] = useState(today);

  const items = useQuery({ queryKey: ['controlled', 'items'], queryFn: () => api<ControlledItemDto[]>('/master/controlled-items') });
  const report = useQuery({ queryKey: ['controlled', 'report', year], enabled: seesReport, queryFn: () => api<ControlledQuotaReportRow[]>(`/purch/controlled-quotas/report?year=${year}`) });
  const quotas = useQuery({ queryKey: ['controlled', 'quotas', year], queryFn: () => api<ControlledQuotaDto[]>(`/master/controlled-quotas?year=${year}`) });
  const register = useQuery({
    queryKey: ['controlled', 'register', itemId, from, to], enabled: seesRegister && !!itemId && from <= to,
    queryFn: () => api<ControlledRegisterDto>(`/inv/controlled-register?itemId=${itemId}&from=${from}&to=${to}`),
  });
  const itemOptions = (items.data ?? []).map((i) => ({ value: i.id, label: `${i.code} — ${i.name} (${i.uom})` }));
  const yearPicker = <InputNumber aria-label="Year" min={2000} max={2100} value={year} onChange={(v) => v && setYear(v)} />;

  const reportTab = (
    <>
      <Space style={{ marginBottom: 12 }}>{yearPicker}</Space>
      <Table<ControlledQuotaReportRow>
        size="small" rowKey="itemId" loading={report.isLoading} dataSource={report.data ?? []} pagination={false}
        locale={{ emptyText: report.error ? errorText(report.error) : 'No controlled items' }}
        columns={[
          { title: 'Item', render: (_, r) => `${r.itemCode} — ${r.itemName}` },
          { title: 'Unit', dataIndex: 'uom' },
          { title: 'Quota', align: 'right', render: (_, r) => (r.quotaQty === null ? <Tag color="red">No quota: purchases refused</Tag> : qty(r.quotaQty)) },
          { title: 'Authority ref.', render: (_, r) => r.authorityRef ?? '' },
          { title: 'Received', align: 'right', render: (_, r) => qty(r.received) },
          { title: 'Open orders', align: 'right', render: (_, r) => qty(r.openOrders) },
          { title: 'Remaining', align: 'right', render: (_, r) => (r.remaining?.startsWith('-') ? <Tag color="red">{qty(r.remaining)}</Tag> : qty(r.remaining)) },
          { title: 'Used', align: 'right', render: (_, r) => (r.usedPct === null ? '' : `${formatDecimal(r.usedPct, 2)} %`) },
        ]}
      />
    </>
  );

  const quotaTab = (
    <>
      <Space style={{ marginBottom: 12 }}>
        {yearPicker}
        {manage && <Button type="primary" onClick={() => setForm({ itemId: '', quotaYear: year, quotaQty: '', authorityRef: '', notes: '' })}>Record quota</Button>}
      </Space>
      <Table<ControlledQuotaDto>
        size="small" rowKey="id" loading={quotas.isLoading} dataSource={quotas.data ?? []} pagination={false}
        locale={{ emptyText: quotas.error ? errorText(quotas.error) : 'No quotas for the year' }}
        columns={[
          { title: 'Year', dataIndex: 'quotaYear' },
          { title: 'Item', render: (_, r) => `${r.itemCode} — ${r.itemName}` },
          { title: 'Quota', align: 'right', render: (_, r) => `${qty(r.quotaQty)} ${r.uom}` },
          { title: 'Authority ref.', dataIndex: 'authorityRef' },
          { title: 'Notes', dataIndex: 'notes' },
          { title: 'Last changed', render: (_, r) => `${r.updatedBy}, ${formatDateTime(r.updatedAt)}` },
          { title: '', render: (_, r) => manage && <Button type="link" onClick={() => setForm({ id: r.id, itemId: r.itemId, quotaYear: r.quotaYear, quotaQty: r.quotaQty, authorityRef: r.authorityRef, notes: r.notes ?? '' })}>Change</Button> },
        ]}
      />
    </>
  );

  const reg = register.data;
  const registerTab = (
    <>
      <Space style={{ marginBottom: 12 }} wrap>
        <Select style={{ width: 360 }} placeholder="Controlled item" value={itemId} onChange={setItemId} options={itemOptions} loading={items.isLoading} />
        <Input type="date" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input type="date" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
      </Space>
      {register.error && <Alert type="error" message={errorText(register.error)} />}
      {reg && (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text strong>
            {reg.item.code} — {reg.item.name}, {formatDate(reg.from)} to {formatDate(reg.to)}: opening {qty(reg.opening)} + receipts {qty(reg.receipts)} − issues {qty(reg.issues)} = closing {qty(reg.closing)} {reg.item.uom}
          </Typography.Text>
          {reg.lots.length === 0 && <Typography.Text type="secondary">No lots with stock or movements in the period.</Typography.Text>}
          {reg.lots.map((lot: ControlledRegisterLot) => (
            <Card key={lot.lotId} size="small" title={<>Lot {lot.lotNo} <Tag>{lot.status}</Tag>{lot.owner === 'CUSTOMER' && <Tag color="purple">Customer-owned</Tag>}</>}
              extra={`Opening ${qty(lot.opening)} · Receipts ${qty(lot.receipts)} · Issues ${qty(lot.issues)} · Closing ${qty(lot.closing)}`}>
              <Table size="small" rowKey="movementId" dataSource={lot.entries} pagination={false} locale={{ emptyText: 'No movements in the period' }}
                columns={[
                  { title: 'Date', render: (_, e) => formatDate(e.date), width: 110 },
                  { title: 'Movement', dataIndex: 'movementType' },
                  { title: 'Document', render: (_, e) => `${e.refDocType} ${e.refDocId}` },
                  { title: 'Received', align: 'right', render: (_, e) => (e.qty.startsWith('-') ? '' : qty(e.qty)) },
                  { title: 'Issued', align: 'right', render: (_, e) => (e.qty.startsWith('-') ? qty(e.qty.slice(1)) : '') },
                  { title: 'Balance', align: 'right', render: (_, e) => qty(e.balance) },
                  { title: 'Posted by', dataIndex: 'postedBy' },
                ]} />
            </Card>
          ))}
        </Space>
      )}
    </>
  );

  return (
    <>
      <PageHeader title="Controlled substances">
        Annual quota per controlled item (the authority&apos;s quota letter). Purchase orders and receipts that would take an
        item past its remaining quota for the year are refused; without a quota for the year they are refused too. The register
        is read from the stock ledger: receipts, issues and balance per lot.
      </PageHeader>
      <Tabs items={[
        ...(seesReport ? [{ key: 'report', label: 'Quota report', children: reportTab }] : []),
        { key: 'quotas', label: 'Quotas', children: quotaTab },
        ...(seesRegister ? [{ key: 'register', label: 'Register', children: registerTab }] : []),
      ]} />
      <Modal open={!!form} title={form?.id ? 'Change quota' : 'Record quota'} okText="Save"
        onCancel={() => setForm(null)}
        onOk={async () => {
          if (!form) return;
          try {
            const body = { quotaQty: form.quotaQty.trim(), authorityRef: form.authorityRef.trim(), notes: form.notes.trim() || null };
            if (form.id) await api(`/master/controlled-quotas/${form.id}`, { method: 'PATCH', body });
            else await api('/master/controlled-quotas', { method: 'POST', body: { ...body, itemId: form.itemId, quotaYear: form.quotaYear } });
            void message.success('Quota saved');
            setForm(null);
            await qc.invalidateQueries({ queryKey: ['controlled'] });
          } catch (err) {
            void message.error(errorText(err));
          }
        }}>
        {form && (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Select style={{ width: '100%' }} placeholder="Controlled item" disabled={!!form.id} value={form.itemId || undefined}
              onChange={(v) => setForm({ ...form, itemId: v })} options={itemOptions} />
            <InputNumber aria-label="Quota year" style={{ width: '100%' }} disabled={!!form.id} min={2000} max={2100} value={form.quotaYear}
              onChange={(v) => v && setForm({ ...form, quotaYear: v })} />
            <Input placeholder="Quota (item's base unit)" value={form.quotaQty} onChange={(e) => setForm({ ...form, quotaQty: e.target.value })} />
            <Input placeholder="Authority quota letter / permit no." value={form.authorityRef} onChange={(e) => setForm({ ...form, authorityRef: e.target.value })} />
            <Input placeholder="Notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </Space>
        )}
      </Modal>
    </>
  );
}
