// Lot date correction (M5 task 1; owner confirmed 2026-11-30; 0043). Shown in the QC lot drawer. The QC Manager
// (qc.lot.correct_dates) fixes a wrong mfg / expiry / retest date while the lot is QUARANTINE / UNDER_TEST: attach the
// supplier's CoA to the sample request, pick it, enter the right dates, sign APPROVED with a reason. Refused after
// QC approval (an expiry is never changed or extended then) and for FG lots (dates from the batch record).
import { useEffect, useState } from 'react';
import dayjs from 'dayjs';
import { Alert, App, Button, DatePicker, Select, Space, Table, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import type { AttachmentDto, LotDatesDto } from '@albert/shared';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { AttachmentsPanel } from '../../components/Attachments';
import { ESignModal } from '../../components/ESignModal';
import { companyToday, formatDate, formatDateTime, toBusinessDate } from '../../lib/format';

const SAMPLE_REQUESTS = 'qc.sample_requests';

interface Dates {
  mfgDate: string | null;
  expiryDate: string | null;
  retestDate: string | null;
}

function DateField({ label, value, onChange, future = true }: { label: string; value: string | null; onChange(v: string | null): void; future?: boolean }) {
  return (
    <Space direction="vertical" size={2}>
      <span>{label}</span>
      <DatePicker
        aria-label={label}
        format="DD-MM-YYYY"
        value={value ? dayjs(value) : null}
        disabledDate={future ? undefined : (d) => toBusinessDate(d) > companyToday()}
        onChange={(d) => onChange(d ? toBusinessDate(d) : null)}
      />
    </Space>
  );
}

export function LotDatesSection({ lotId, onCorrected }: { lotId: string; onCorrected(): Promise<void> }) {
  const { can } = useAuth();
  const { message } = App.useApp();
  const { data: d, refetch } = useQuery({ queryKey: ['qc', 'lot-dates', lotId], queryFn: () => api<LotDatesDto>(`/qc/lots/${lotId}/date-corrections`) });
  // Same key as the attachments panel, so an upload shows up here at once.
  const files = useQuery({
    queryKey: ['attachments', SAMPLE_REQUESTS, d?.sampleRequestId ?? ''],
    queryFn: () => api<AttachmentDto[]>(`/core/attachments/${SAMPLE_REQUESTS}/${d?.sampleRequestId ?? ''}`),
    enabled: !!d?.sampleRequestId,
  });
  const [dates, setDates] = useState<Dates>({ mfgDate: null, expiryDate: null, retestDate: null });
  const [coaId, setCoaId] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);
  useEffect(() => {
    if (d) setDates({ mfgDate: d.mfgDate, expiryDate: d.expiryDate, retestDate: d.retestDate });
  }, [d]);
  if (!d) return null;

  const corrector = can('qc.lot.correct_dates');
  const open = d.itemType !== 'FG' && (d.lotStatus === 'QUARANTINE' || d.lotStatus === 'UNDER_TEST');
  const coaFiles = (files.data ?? []).filter((f) => f.voided === null);
  const changed = dates.mfgDate !== d.mfgDate || dates.expiryDate !== d.expiryDate || dates.retestDate !== d.retestDate;
  const ordered =
    (dates.expiryDate === null || dates.mfgDate === null || dates.expiryDate > dates.mfgDate) &&
    (dates.retestDate === null || dates.expiryDate === null || dates.retestDate <= dates.expiryDate) &&
    (dates.retestDate === null || dates.mfgDate === null || dates.retestDate > dates.mfgDate);
  const show = (x: string | null) => formatDate(x) || 'none';

  return (
    <div>
      <Typography.Title level={5}>Date correction</Typography.Title>
      {!open && (
        <Typography.Paragraph type="secondary">
          {d.itemType === 'FG'
            ? 'Finished-goods lots take their dates from the batch record; QC does not correct them.'
            : `The lot is ${d.lotStatus}: its dates were corrected only before QC approval. An expiry date is never changed or extended after that.`}
        </Typography.Paragraph>
      )}
      {open && corrector && (
        <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            Fixes a wrong date entered at receipt (not an extension). Attach the supplier&apos;s CoA to the sample request, choose it, enter the right dates and sign.
          </Typography.Text>
          {d.sampleRequestId && <AttachmentsPanel recordTable={SAMPLE_REQUESTS} recordId={d.sampleRequestId} canUpload={corrector} gmp />}
          <Space wrap>
            <DateField label="Manufacturing date" value={dates.mfgDate} future={false} onChange={(v) => setDates({ ...dates, mfgDate: v })} />
            <DateField label="Expiry date" value={dates.expiryDate} onChange={(v) => setDates({ ...dates, expiryDate: v })} />
            <DateField label="Retest date" value={dates.retestDate} onChange={(v) => setDates({ ...dates, retestDate: v })} />
            <Space direction="vertical" size={2}>
              <span>Supplier CoA</span>
              <Select<string>
                aria-label="Supplier CoA"
                style={{ width: 260 }}
                placeholder={coaFiles.length ? 'Choose the CoA file' : 'Attach the CoA first'}
                value={coaId ?? undefined}
                onChange={setCoaId}
                options={coaFiles.map((f) => ({ value: f.id, label: f.fileName }))}
              />
            </Space>
          </Space>
          {!ordered && <Alert type="error" showIcon message="Expiry after manufacture; retest after manufacture and on or before expiry" />}
          <Button type="primary" disabled={!changed || !ordered || !coaId} onClick={() => setSigning(true)}>
            Correct dates
          </Button>
        </Space>
      )}

      {d.corrections.length > 0 && (
        <Table
          rowKey="id"
          size="small"
          pagination={false}
          style={{ marginTop: 12 }}
          dataSource={d.corrections}
          columns={[
            { title: 'When', render: (_, c) => formatDateTime(c.correctedAt) },
            { title: 'Lot was', dataIndex: 'lotStatus' },
            { title: 'Mfg', render: (_, c) => `${show(c.oldMfgDate)} → ${show(c.newMfgDate)}` },
            { title: 'Expiry', render: (_, c) => `${show(c.oldExpiryDate)} → ${show(c.newExpiryDate)}` },
            { title: 'Retest', render: (_, c) => `${show(c.oldRetestDate)} → ${show(c.newRetestDate)}` },
            { title: 'By', dataIndex: 'correctedByName' },
            { title: 'Reason', dataIndex: 'reason' },
          ]}
        />
      )}

      <ESignModal
        open={signing}
        title={`Correct the dates of lot ${d.lotNo}`}
        meaning="APPROVED"
        summary={`Mfg ${show(d.mfgDate)} → ${show(dates.mfgDate)}, expiry ${show(d.expiryDate)} → ${show(dates.expiryDate)}, retest ${show(d.retestDate)} → ${show(dates.retestDate)}. Give the reason: what was entered wrongly.`}
        okText="Correct"
        onCancel={() => setSigning(false)}
        onSubmit={async (r) => {
          await api(`/qc/lots/${lotId}/date-corrections`, { method: 'POST', body: { ...dates, coaAttachmentId: coaId, signature: r.signature } });
          void message.success('Dates corrected');
          setSigning(false);
          setCoaId(null);
          await refetch();
          await onCorrected();
        }}
      />
    </div>
  );
}
