// Fixed assets (owner 2026-12-04, FIN-06; 0091). Register: the Accountant registers and capitalises assets; a Finance
// Manager disposes of them (e-signature). Depreciation: one run per month (fiscal period), idempotent; a Finance Manager
// reverses the latest. Categories: Finance keeps method, rate and the category's own accounts. Register and schedule
// reports with Excel are under Finance → Reports.
import { useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Descriptions, Drawer, Input, InputNumber, Modal, Select, Space, Table, Tabs, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AssetCategoryRequest,
  DepreciationMethod,
  DepreciationRunStatus,
  FixedAssetRequest,
  FixedAssetStatus,
  type AssetCategoryDto,
  type DepreciationRunDto,
  type FiscalPeriodDto,
  type FixedAssetDto,
} from '@albert/shared';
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

const assetsKey = ['fin', 'assets'];
const runsKey = ['fin', 'depreciation-runs'];
const categoriesKey = ['fin', 'asset-categories'];
const METHOD: Record<DepreciationMethod, string> = { STRAIGHT_LINE: 'Straight line', REDUCING_BALANCE: 'Reducing balance' };
const monthText = (month: string | null) => (month ? `${month.slice(5, 7)}-${month.slice(0, 4)}` : '—');

const useCategories = () => useQuery({ queryKey: categoriesKey, queryFn: () => api<AssetCategoryDto[]>('/fin/asset-categories') });

export function FixedAssetsPage() {
  const { can } = useAuth();
  return (
    <>
      <PageHeader title="Fixed assets">
        The asset register, the monthly depreciation run and the asset categories. The register and the depreciation schedule (with Excel) are under Finance → Reports.
      </PageHeader>
      <Tabs
        items={[
          { key: 'register', label: 'Register', children: <Register /> },
          { key: 'runs', label: 'Depreciation runs', children: <Runs /> },
          { key: 'categories', label: 'Categories', children: <Categories canManage={can('fin.master.manage')} /> },
        ]}
      />
    </>
  );
}

// ---------------------------------------------------------------- register

function Register() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const [openId, setOpenId] = useDocumentId();
  const [adding, setAdding] = useState(false);
  const reload = () => qc.invalidateQueries({ queryKey: assetsKey });
  return (
    <>
      <DataTable<FixedAssetDto>
        title="Fixed assets"
        path="/fin/assets"
        queryKey={assetsKey}
        filters={[statusFilter(FixedAssetStatus)]}
        searchPlaceholder="Search number, name, serial or location"
        toolbar={can('fin.asset.manage') ? <Button type="primary" onClick={() => setAdding(true)}>Register asset</Button> : undefined}
        onRowClick={(r) => setOpenId(r.id)}
        columns={[
          { key: 'docNo', title: 'Number' },
          { key: 'name', title: 'Asset' },
          { key: 'categoryCode', title: 'Category' },
          { key: 'location', title: 'Location', render: (r) => r.location ?? '—', exportValue: (r) => r.location ?? '' },
          { key: 'cost', title: 'Cost (PKR)', render: (r) => formatDecimal(r.cost), exportValue: (r) => r.cost, exportFormat: 'money' },
          { key: 'accumulated', title: 'Accumulated dep.', render: (r) => formatDecimal(r.accumulated), exportValue: (r) => r.accumulated, exportFormat: 'money' },
          { key: 'netBookValue', title: 'Net book value', render: (r) => formatDecimal(r.netBookValue), exportValue: (r) => r.netBookValue, exportFormat: 'money' },
          { key: 'depreciatedTo', title: 'Depreciated to', render: (r) => monthText(r.depreciatedTo), exportValue: (r) => monthText(r.depreciatedTo) },
          { key: 'status', title: 'Status', render: (r) => <StatusTag status={r.status} /> },
        ]}
      />
      {adding && <AssetEditor asset={null} onClose={() => setAdding(false)} onSaved={async (id) => { await reload(); setOpenId(id); }} />}
      {openId && <AssetDrawer id={openId} onClose={() => setOpenId(null)} onChanged={reload} />}
    </>
  );
}

function AssetEditor({ asset, onClose, onSaved }: { asset: FixedAssetDto | null; onClose(): void; onSaved(id: string): Promise<unknown> }) {
  const categories = useCategories();
  const [v, setV] = useState({
    name: asset?.name ?? '',
    categoryId: asset?.categoryId,
    location: asset?.location ?? '',
    serialNo: asset?.serialNo ?? '',
    vendorId: asset?.vendorId ?? undefined,
    acquisitionDate: asset?.acquisitionDate ?? companyToday(),
    inServiceDate: asset?.inServiceDate ?? companyToday(),
    depreciationStart: asset?.depreciationStart ?? null,
    cost: asset?.cost ?? '',
    residualValue: asset?.residualValue ?? '',
    openingAccumulated: asset?.openingAccumulated ?? '',
    notes: asset?.notes ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const parsed = FixedAssetRequest.safeParse({
      ...v,
      location: v.location || null,
      serialNo: v.serialNo || null,
      vendorId: v.vendorId ?? null,
      residualValue: v.residualValue || undefined,
      openingAccumulated: v.openingAccumulated || undefined,
      notes: v.notes || null,
    });
    if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('; '));
    setBusy(true);
    try {
      const saved = await api<FixedAssetDto>(asset ? `/fin/assets/${asset.id}` : '/fin/assets', { method: asset ? 'PATCH' : 'POST', body: parsed.data });
      await onSaved(saved.id);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open width={760} title={asset ? `Edit ${asset.docNo}` : 'Register a fixed asset'} okText="Save draft" confirmLoading={busy} onOk={save} onCancel={onClose}>
      <Space direction="vertical" style={{ width: '100%' }}>
        {error && <Alert type="error" showIcon message={error} />}
        <Input aria-label="Asset name" placeholder="Asset name" value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} />
        <Select
          aria-label="Category"
          placeholder="Category"
          value={v.categoryId}
          onChange={(id) => setV({ ...v, categoryId: id })}
          options={(categories.data ?? []).filter((c) => c.isActive).map((c) => ({ value: c.id, label: `${c.code} — ${c.name} (${METHOD[c.method]} ${formatDecimal(c.ratePct, 2)} %)` }))}
          style={{ width: '100%' }}
        />
        <Space wrap>
          <Input aria-label="Location" placeholder="Location" value={v.location} onChange={(e) => setV({ ...v, location: e.target.value })} style={{ width: 220 }} />
          <Input aria-label="Serial number" placeholder="Serial / tag no." value={v.serialNo} onChange={(e) => setV({ ...v, serialNo: e.target.value })} style={{ width: 220 }} />
        </Space>
        <RefSelect path="/master/vendors" aria-label="Supplier" placeholder="Supplier (optional)" value={v.vendorId} onChange={(id) => setV({ ...v, vendorId: id })} />
        <Space wrap>
          <span>Acquired <DatePicker aria-label="Acquisition date" format="DD-MM-YYYY" value={dayjs(v.acquisitionDate)} onChange={(d) => d && setV({ ...v, acquisitionDate: toBusinessDate(d) })} /></span>
          <span>In service <DatePicker aria-label="In-service date" format="DD-MM-YYYY" value={dayjs(v.inServiceDate)} onChange={(d) => d && setV({ ...v, inServiceDate: toBusinessDate(d) })} /></span>
          <span>
            Depreciate from{' '}
            <DatePicker picker="month" aria-label="Depreciation start" format="MM-YYYY" placeholder="In-service month" value={v.depreciationStart ? dayjs(v.depreciationStart) : null}
              onChange={(d) => setV({ ...v, depreciationStart: d ? `${d.format('YYYY-MM')}-01` : null })} />
          </span>
        </Space>
        <Space wrap>
          <InputNumber<string> aria-label="Cost" placeholder="Cost (PKR)" stringMode min="0" precision={2} value={v.cost || null} onChange={(a) => setV({ ...v, cost: a ?? '' })} style={{ width: 180 }} />
          <InputNumber<string> aria-label="Residual value" placeholder="Residual value" stringMode min="0" precision={2} value={v.residualValue || null} onChange={(a) => setV({ ...v, residualValue: a ?? '' })} style={{ width: 180 }} />
          <InputNumber<string> aria-label="Opening accumulated depreciation" placeholder="Accumulated dep. brought in" stringMode min="0" precision={2} value={v.openingAccumulated || null}
            onChange={(a) => setV({ ...v, openingAccumulated: a ?? '' })} style={{ width: 240 }} />
        </Space>
        <Typography.Text type="secondary">For an asset brought in with history, enter the accumulated depreciation to date and the first month still to depreciate.</Typography.Text>
        <Input.TextArea rows={2} aria-label="Notes" placeholder="Notes" value={v.notes} onChange={(e) => setV({ ...v, notes: e.target.value })} />
      </Space>
    </Modal>
  );
}

function AssetDrawer({ id, onClose, onChanged }: { id: string; onClose(): void; onChanged(): Promise<unknown> }) {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [capitalising, setCapitalising] = useState(false);
  const [capDate, setCapDate] = useState(companyToday());
  const [disposing, setDisposing] = useState(false);
  const [disposal, setDisposal] = useState({ disposalDate: companyToday(), proceeds: '' });
  const detail = useQuery({ queryKey: [...assetsKey, 'detail', id], queryFn: () => api<FixedAssetDto>(`/fin/assets/${id}`) });
  const a = detail.data;
  const reload = async () => {
    await qc.invalidateQueries({ queryKey: [...assetsKey, 'detail', id] });
    await onChanged();
  };
  const manage = can('fin.asset.manage');
  const capitalise = async () => {
    try {
      await api(`/fin/assets/${id}/capitalise`, { method: 'POST', body: { capitalisationDate: capDate }, idempotencyKey: newIdempotencyKey() });
      void message.success('Asset capitalised');
      setCapitalising(false);
      await reload();
    } catch (err) {
      void message.error(errorText(err));
    }
  };
  return (
    <Drawer
      open
      onClose={onClose}
      width={900}
      title={a ? `Fixed asset ${a.docNo}` : 'Fixed asset'}
      extra={
        a && (
          <Space>
            {manage && a.status === 'DRAFT' && <Button onClick={() => setEditing(true)}>Edit</Button>}
            {manage && a.status === 'DRAFT' && <Button danger onClick={() => setCancelling(true)}>Cancel</Button>}
            {manage && a.status === 'DRAFT' && <Button type="primary" onClick={() => setCapitalising(true)}>Capitalise</Button>}
            {can('fin.asset.dispose') && a.status === 'ACTIVE' && <Button danger onClick={() => setDisposing(true)}>Dispose</Button>}
          </Space>
        )
      }
    >
      {a && (
        <>
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Asset">{a.name}</Descriptions.Item>
            <Descriptions.Item label="Status"><StatusTag status={a.status} /></Descriptions.Item>
            <Descriptions.Item label="Category">{a.categoryCode} — {a.categoryName} ({METHOD[a.method]} {formatDecimal(a.ratePct, 2)} % a year)</Descriptions.Item>
            <Descriptions.Item label="Location / serial">{a.location ?? '—'} / {a.serialNo ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="Supplier">{a.vendorName ?? '—'}</Descriptions.Item>
            <Descriptions.Item label="Acquired / in service">{formatDate(a.acquisitionDate)} / {formatDate(a.inServiceDate)}</Descriptions.Item>
            <Descriptions.Item label="Cost (PKR)">{formatDecimal(a.cost)}</Descriptions.Item>
            <Descriptions.Item label="Residual value">{formatDecimal(a.residualValue)}</Descriptions.Item>
            <Descriptions.Item label="Accumulated depreciation">{formatDecimal(a.accumulated)} (brought in {formatDecimal(a.openingAccumulated)})</Descriptions.Item>
            <Descriptions.Item label="Net book value">{formatDecimal(a.netBookValue)}</Descriptions.Item>
            <Descriptions.Item label="Depreciation">from {monthText(a.depreciationStart)}, done to {monthText(a.depreciatedTo)}</Descriptions.Item>
            <Descriptions.Item label="Capitalised">{a.capitalisationDate ? `${formatDate(a.capitalisationDate)} · journal ${a.acquisitionJournalDocNo ?? '—'}` : '—'}</Descriptions.Item>
            {a.status === 'DISPOSED' && (
              <Descriptions.Item label="Disposed" span={2}>
                {formatDate(a.disposalDate)} by {a.disposedByName}: proceeds {formatDecimal(a.disposalProceeds ?? '0')}, accumulated {formatDecimal(a.accumulatedAtDisposal ?? '0')},{' '}
                {Number(a.disposalGain) < 0 ? `loss ${formatDecimal(String(-Number(a.disposalGain)))}` : `gain ${formatDecimal(a.disposalGain ?? '0')}`} · {a.disposalReason} · journal {a.disposalJournalDocNo ?? '—'}
              </Descriptions.Item>
            )}
            {a.notes && <Descriptions.Item label="Notes" span={2}>{a.notes}</Descriptions.Item>}
          </Descriptions>
          <Typography.Title level={5} style={{ marginTop: 16 }}>Depreciation</Typography.Title>
          <Table
            rowKey={(l) => `${l.runId}-${l.month}`}
            size="small"
            pagination={false}
            dataSource={a.depreciation}
            locale={{ emptyText: 'Not depreciated yet' }}
            columns={[
              { title: 'Month', render: (_, l) => monthText(l.month) },
              { title: 'Amount (PKR)', render: (_, l) => formatDecimal(l.amount) },
              { title: 'Run', render: (_, l) => <StatusTag status={l.runStatus} /> },
            ]}
          />
        </>
      )}
      {editing && a && <AssetEditor asset={a} onClose={() => setEditing(false)} onSaved={reload} />}
      <Modal open={capitalising} title={`Capitalise ${a?.docNo ?? ''}`} okText="Capitalise" onOk={capitalise} onCancel={() => setCapitalising(false)}>
        <Space direction="vertical">
          <Typography.Text>
            Posts Dr the category's cost account {a ? formatDecimal(a.cost) : ''}
            {a && Number(a.openingAccumulated) > 0 ? ` / Cr accumulated depreciation ${formatDecimal(a.openingAccumulated)}` : ''} / Cr fixed asset clearing, on this date (an open period).
            The register entry is fixed afterwards.
          </Typography.Text>
          <DatePicker aria-label="Capitalisation date" format="DD-MM-YYYY" value={dayjs(capDate)} onChange={(d) => d && setCapDate(toBusinessDate(d))} />
        </Space>
      </Modal>
      <ESignModal
        open={disposing}
        title={`Dispose of ${a?.docNo ?? ''}`}
        meaning="APPROVED"
        summary="Removes the asset at cost and its accumulated depreciation; proceeds to the bank; the difference to gain or loss on disposal. Dispose after the last month depreciated."
        okText="Dispose"
        onCancel={() => setDisposing(false)}
        onSubmit={async (r) => {
          await api(`/fin/assets/${id}/dispose`, { method: 'POST', body: { ...disposal, proceeds: disposal.proceeds || '0', signature: r.signature }, idempotencyKey: newIdempotencyKey() });
          void message.success('Asset disposed');
          setDisposing(false);
          await reload();
        }}
      >
        <Space wrap style={{ marginBottom: 12 }}>
          <DatePicker aria-label="Disposal date" format="DD-MM-YYYY" value={dayjs(disposal.disposalDate)} onChange={(d) => d && setDisposal({ ...disposal, disposalDate: toBusinessDate(d) })} />
          <InputNumber<string> aria-label="Proceeds" placeholder="Proceeds (PKR, 0 if scrapped)" stringMode min="0" precision={2} value={disposal.proceeds || null}
            onChange={(p) => setDisposal({ ...disposal, proceeds: p ?? '' })} style={{ width: 240 }} />
        </Space>
      </ESignModal>
      <ReasonModal
        open={cancelling}
        title={`Cancel ${a?.docNo ?? ''}?`}
        text="Nothing was posted. The asset stays on record as CANCELLED."
        reasonRequired
        danger
        okText="Cancel asset"
        onCancel={() => setCancelling(false)}
        onSubmit={async (reason) => {
          await api(`/fin/assets/${id}/cancel`, { method: 'POST', body: { reason } });
          setCancelling(false);
          await reload();
        }}
      />
    </Drawer>
  );
}

// ---------------------------------------------------------------- depreciation runs

function Runs() {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const [periodId, setPeriodId] = useState<string | undefined>();
  const [reversing, setReversing] = useState<DepreciationRunDto | null>(null);
  const periods = useQuery({ queryKey: ['core', 'periods'], queryFn: () => api<FiscalPeriodDto[]>('/core/fiscal-periods') });
  const today = companyToday();
  const reload = () => qc.invalidateQueries({ queryKey: runsKey }).then(() => qc.invalidateQueries({ queryKey: assetsKey }));
  const run = () =>
    modal.confirm({
      title: 'Run depreciation?',
      content: 'Depreciates every capitalised asset up to this month (catching up months not yet run) and posts one journal on the period\'s last day. Running a month again changes nothing.',
      okText: 'Run',
      onOk: async () => {
        try {
          const r = await api<DepreciationRunDto>('/fin/depreciation-runs', { method: 'POST', body: { periodId }, idempotencyKey: newIdempotencyKey() });
          void message.success(`Depreciation for ${r.periodName}: PKR ${formatDecimal(r.total)}`);
          await reload();
        } catch (err) {
          void message.error(errorText(err));
        }
      },
    });
  return (
    <>
      {can('fin.asset.manage') && (
        <Space style={{ marginBottom: 12 }}>
          <Select
            aria-label="Period"
            placeholder="Period (ended, open)"
            style={{ width: 220 }}
            value={periodId}
            onChange={setPeriodId}
            options={(periods.data ?? []).filter((p) => p.status === 'OPEN' && p.endDate <= today).map((p) => ({ value: p.id, label: p.name }))}
          />
          <Button type="primary" disabled={!periodId} onClick={run}>Run depreciation</Button>
        </Space>
      )}
      <DataTable<DepreciationRunDto>
        title="Depreciation runs"
        path="/fin/depreciation-runs"
        queryKey={runsKey}
        filters={[statusFilter(DepreciationRunStatus)]}
        columns={[
          { key: 'periodName', title: 'Period' },
          { key: 'runDate', title: 'Journal date', render: (r) => formatDate(r.runDate), exportValue: (r) => formatDate(r.runDate) },
          { key: 'total', title: 'Depreciation (PKR)', render: (r) => formatDecimal(r.total), exportValue: (r) => r.total, exportFormat: 'money' },
          { key: 'categories', title: 'By category', render: (r) => r.categories.map((c) => `${c.code} ${formatDecimal(c.amount)}`).join(' · '), exportValue: (r) => r.categories.map((c) => `${c.code} ${c.amount}`).join('; ') },
          { key: 'assetCount', title: 'Assets', render: (r) => String(r.assetCount), exportValue: (r) => String(r.assetCount) },
          { key: 'journalDocNo', title: 'Journal', render: (r) => r.journalDocNo ?? '—', exportValue: (r) => r.journalDocNo ?? '' },
          { key: 'createdByName', title: 'Run by' },
          {
            key: 'status',
            title: 'Status',
            render: (r) => (
              <Space>
                <StatusTag status={r.status} />
                {r.status === 'REVERSED' && <span style={{ fontSize: 12 }}>{formatDate(r.reversalDate)} by {r.reversedByName}: {r.reversalReason}</span>}
                {r.status === 'POSTED' && can('fin.asset.reverse') && <Button size="small" danger onClick={(e) => { e.stopPropagation(); setReversing(r); }}>Reverse</Button>}
              </Space>
            ),
          },
        ]}
      />
      <ESignModal
        open={!!reversing}
        title={`Reverse the depreciation for ${reversing?.periodName ?? ''}`}
        meaning="REVERSED"
        summary="Mirrors the run's journal today; its months are depreciated again by the next run. Only the latest run, and not once an asset in it was disposed."
        okText="Reverse"
        onCancel={() => setReversing(null)}
        onSubmit={async (r) => {
          await api(`/fin/depreciation-runs/${reversing!.id}/reverse`, { method: 'POST', body: { signature: r.signature }, idempotencyKey: newIdempotencyKey() });
          void message.success('Depreciation run reversed');
          setReversing(null);
          await reload();
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------- categories

function Categories({ canManage }: { canManage: boolean }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const list = useCategories();
  const [editing, setEditing] = useState<AssetCategoryDto | 'new' | null>(null);
  const [form, setForm] = useState<Partial<AssetCategoryRequest>>({});
  const [error, setError] = useState<string | null>(null);
  const open = (c: AssetCategoryDto | 'new') => {
    setEditing(c);
    setError(null);
    setForm(c === 'new' ? { method: 'STRAIGHT_LINE' } : { code: c.code, name: c.name, method: c.method, ratePct: c.ratePct, costAccountId: c.costAccountId, accumAccountId: c.accumAccountId, expenseAccountId: c.expenseAccountId });
  };
  const locked = editing !== null && editing !== 'new' && editing.inUse;
  return (
    <>
      {canManage && <Button style={{ marginBottom: 12 }} onClick={() => open('new')}>Add category</Button>}
      <Table<AssetCategoryDto>
        rowKey="id"
        size="small"
        pagination={false}
        loading={list.isLoading}
        dataSource={list.data ?? []}
        columns={[
          { title: 'Code', dataIndex: 'code' },
          { title: 'Name', render: (_, c) => `${c.name}${c.isPlaceholder ? ' (Finance to confirm)' : ''}` },
          { title: 'Method', render: (_, c) => METHOD[c.method] },
          { title: 'Rate a year', render: (_, c) => `${formatDecimal(c.ratePct, 4)} %` },
          { title: 'Cost / accumulated / expense accounts', render: (_, c) => `${c.costAccountCode} / ${c.accumAccountCode} / ${c.expenseAccountCode}` },
          { title: 'Status', render: (_, c) => <StatusTag status={c.isActive ? 'ACTIVE' : 'INACTIVE'} /> },
          ...(canManage
            ? [{
                title: '',
                render: (_: unknown, c: AssetCategoryDto) => (
                  <Space>
                    <Button size="small" onClick={() => open(c)}>Edit</Button>
                    <Button
                      size="small"
                      onClick={async () => {
                        try {
                          await api(`/fin/asset-categories/${c.id}/${c.isActive ? 'deactivate' : 'activate'}`, { method: 'POST', body: c.isActive ? { reason: 'No longer used' } : {} });
                          await qc.invalidateQueries({ queryKey: categoriesKey });
                        } catch (err) {
                          void message.error(errorText(err));
                        }
                      }}
                    >
                      {c.isActive ? 'Deactivate' : 'Activate'}
                    </Button>
                  </Space>
                ),
              }]
            : []),
        ]}
      />
      <Modal
        open={editing !== null}
        title={editing === 'new' ? 'Add asset category' : `Edit ${editing?.code ?? ''}`}
        okText="Save"
        onCancel={() => setEditing(null)}
        onOk={async () => {
          const parsed = AssetCategoryRequest.safeParse(form);
          if (!parsed.success) return setError(parsed.error.issues.map((i) => i.message).join('; '));
          try {
            await api(editing === 'new' ? '/fin/asset-categories' : `/fin/asset-categories/${(editing as AssetCategoryDto).id}`, { method: editing === 'new' ? 'POST' : 'PATCH', body: parsed.data });
            setEditing(null);
            await qc.invalidateQueries({ queryKey: categoriesKey });
          } catch (err) {
            setError(errorText(err));
          }
        }}
      >
        <Space direction="vertical" style={{ width: '100%' }}>
          {error && <Alert type="error" showIcon message={error} />}
          {locked && <Alert type="info" showIcon message="This category has capitalised assets: only its name can change. Add a new category for a new method, rate or accounts." />}
          <Input aria-label="Code" placeholder="Code, e.g. LAB" value={form.code ?? ''} disabled={editing !== 'new'} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          <Input aria-label="Name" placeholder="Name" value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <Space wrap>
            <Select aria-label="Method" value={form.method} disabled={locked} onChange={(m) => setForm({ ...form, method: m })} options={DepreciationMethod.map((m) => ({ value: m, label: METHOD[m] }))} style={{ width: 200 }} />
            <InputNumber<string> aria-label="Rate" placeholder="Rate % a year" stringMode min="0" max="100" precision={4} disabled={locked} value={form.ratePct ?? null}
              onChange={(r) => setForm({ ...form, ratePct: r ?? '' })} style={{ width: 160 }} />
          </Space>
          {(['costAccountId', 'accumAccountId', 'expenseAccountId'] as const).map((field) => (
            <RefSelect key={field} path="/fin/accounts" disabled={locked} value={form[field]}
              aria-label={field === 'costAccountId' ? 'Cost account' : field === 'accumAccountId' ? 'Accumulated depreciation account' : 'Depreciation expense account'}
              placeholder={field === 'costAccountId' ? 'Cost account (asset, this category only)' : field === 'accumAccountId' ? 'Accumulated depreciation account (asset, this category only)' : 'Depreciation expense account'}
              onChange={(id) => setForm({ ...form, [field]: id })} />
          ))}
        </Space>
      </Modal>
    </>
  );
}
