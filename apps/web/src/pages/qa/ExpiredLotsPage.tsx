// QA → Expired lots (owner decision 2026-11-30; 0042). An EXPIRED finished-goods or customer-return lot is rejected by
// the QA Manager (qa.lot.reject_fg) with an e-signature, reason category EXPIRED, before the Warehouse Manager destroys
// it or returns it with a QA witness. EXPIRED never goes back to RELEASED; the expiry date is never extended. Material
// lots are rejected by QC (QC → Lot disposition).
import { useState } from 'react';
import { Alert, App, Button, Descriptions, Drawer, Input, Space, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { QaLotDto } from '@albert/shared';
import { api } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { DataTable } from '../../components/DataTable';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { StatusTag } from '../../components/StatusTag';
import { formatDate, formatDateTime, formatDecimal } from '../../lib/format';

const queryKey = ['qa', 'lots', 'expired'];

export function ExpiredLotsPage() {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <>
      <PageHeader title="Expired lots">
        Finished-goods and return lots past their expiry date. QA rejects each one with an e-signature (reason EXPIRED); the Warehouse Manager then destroys it or returns it with a
        QA witness. An expired lot is never released again and its expiry date is never extended. Expired raw and packing materials are rejected by QC in Lot disposition.
      </PageHeader>
      <DataTable<QaLotDto>
        title="Expired lots"
        path="/qa/lots/expired"
        queryKey={queryKey}
        searchPlaceholder="Search lot number, item code or name"
        rowKey={(r) => r.lotId}
        onRowClick={(r) => setOpenId(r.lotId)}
        columns={[
          { key: 'lotNo', title: 'Lot' },
          { key: 'kind', title: 'Kind', render: (r) => (r.kind === 'RETURN' ? 'Customer return' : 'Finished goods'), exportValue: (r) => r.kind },
          { key: 'itemCode', title: 'Item', render: (r) => `${r.itemCode} — ${r.itemName}`, exportValue: (r) => `${r.itemCode} — ${r.itemName}` },
          { key: 'expiryDate', title: 'Expired on', render: (r) => formatDate(r.expiryDate), exportValue: (r) => formatDate(r.expiryDate) },
          { key: 'onHand', title: 'On hand', render: (r) => formatDecimal(r.onHand, 4), exportValue: (r) => r.onHand },
          { key: 'lotStatus', title: 'Status', render: (r) => <StatusTag status={r.lotStatus} /> },
        ]}
        actions={(r) => <Button type="link" onClick={() => setOpenId(r.lotId)}>Open</Button>}
      />
      {openId && <LotDrawer id={openId} onClose={() => setOpenId(null)} />}
    </>
  );
}

function LotDrawer({ id, onClose }: { id: string; onClose(): void }) {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const { data: l, refetch } = useQuery({ queryKey: [...queryKey, 'one', id], queryFn: () => api<QaLotDto>(`/qa/lots/${id}`) });
  const [description, setDescription] = useState('');
  const [signing, setSigning] = useState(false);
  const ready = description.trim() === '' || description.trim().length >= 10;

  return (
    <Drawer open width={720} title={l ? `Lot ${l.lotNo} — expired` : 'Expired lot'} onClose={onClose}>
      {l && (
        <Space direction="vertical" size="large" style={{ width: '100%' }}>
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="Item">{`${l.itemCode} — ${l.itemName}`}</Descriptions.Item>
            <Descriptions.Item label="Lot">
              {l.lotNo} <StatusTag status={l.lotStatus} />
            </Descriptions.Item>
            <Descriptions.Item label="Kind">{l.kind === 'RETURN' ? 'Customer return' : 'Finished goods'}</Descriptions.Item>
            <Descriptions.Item label="Expired on">{formatDate(l.expiryDate)}</Descriptions.Item>
            <Descriptions.Item label="On hand">{formatDecimal(l.onHand, 4)}</Descriptions.Item>
          </Descriptions>
          {l.rejection && (
            <Alert
              type="info"
              showIcon
              message={`Rejected by ${l.rejection.decidedByName} on ${formatDateTime(l.rejection.decidedAt)} (EXPIRED)`}
              description={[l.rejection.reason, l.rejection.description].filter(Boolean).join(' — ')}
            />
          )}
          {l.lotStatus === 'EXPIRED' && can('qa.lot.reject_fg') && (
            <Space direction="vertical" style={{ width: 560 }}>
              <Typography.Text>Reason category: EXPIRED. Description (optional, at least 10 characters if given):</Typography.Text>
              <Input.TextArea aria-label="Description" rows={3} maxLength={2000} value={description} onChange={(e) => setDescription(e.target.value)} />
              <Button danger disabled={!ready} onClick={() => setSigning(true)}>
                Reject expired lot
              </Button>
            </Space>
          )}
          <ESignModal
            open={signing}
            title={`Reject lot ${l.lotNo}`}
            meaning="REJECTED"
            summary={`You reject expired lot ${l.lotNo}: it becomes REJECTED and can only be destroyed or returned, with a QA witness.`}
            okText="Reject"
            onCancel={() => setSigning(false)}
            onSubmit={async (r) => {
              const body = { signature: r.signature, category: 'EXPIRED', ...(description.trim() ? { description: description.trim() } : {}) };
              await api(`/qa/lots/${id}/reject`, { method: 'POST', body });
              void message.success('Lot rejected');
              setSigning(false);
              await refetch();
              await qc.invalidateQueries({ queryKey });
            }}
          />
        </Space>
      )}
    </Drawer>
  );
}
