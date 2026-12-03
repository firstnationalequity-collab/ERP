// Inventory control account per item category (core enhancement 1; 0074). The Finance Manager (fin.inventory_account.map)
// maps each category with an e-signature; changing the account of a category that holds stock posts a reclassification
// journal for its whole stock value. A category without an account cannot receive, issue or dispatch stock.
import { useState } from 'react';
import { App, Button, Descriptions, Table, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { InventoryAccountDto } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { RefSelect } from '../../components/RefSelect';
import { formatDate, formatDateTime, formatPKR } from '../../lib/format';

const queryKey = ['fin', 'inventory-accounts'];

export function InventoryAccountsPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const list = useQuery({ queryKey, queryFn: () => api<InventoryAccountDto[]>('/fin/inventory-accounts') });
  const [editing, setEditing] = useState<InventoryAccountDto | null>(null);
  const [accountId, setAccountId] = useState<string | undefined>();
  const [idemKey, setIdemKey] = useState('');
  const manage = can('fin.inventory_account.map');
  const remap = Boolean(editing?.accountId);
  const moves = remap && editing && editing.stockValue !== '0.00';

  return (
    <>
      <PageHeader title="Inventory accounts">
        Each item category&apos;s stock is valued on one inventory control account. Stock of a category with no account cannot be
        posted. Changing the account of a category that holds stock moves its whole value with a reclassification journal dated
        today; earlier postings are never changed, and stock postings dated before the change are refused.
      </PageHeader>
      <Table<InventoryAccountDto>
        rowKey="itemCategoryId"
        loading={list.isLoading}
        dataSource={list.data ?? []}
        pagination={false}
        locale={{ emptyText: list.error ? errorText(list.error) : 'No item categories yet' }}
        expandable={{
          rowExpandable: (r) => r.history.length > 0,
          expandedRowRender: (r) => (
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={r.history}
              columns={[
                { title: 'Account', render: (_, h) => `${h.accountCode} ${h.accountName}` },
                { title: 'Replaced', render: (_, h) => h.previousAccountCode ?? '(first mapping)' },
                { title: 'From', render: (_, h) => (h.effectiveDate ? formatDate(h.effectiveDate) : 'always') },
                { title: 'Value moved', render: (_, h) => (h.previousAccountCode ? formatPKR(h.stockValue) : '') },
                { title: 'Journal', render: (_, h) => h.reclassDocNo ?? '' },
                { title: 'Reason', render: (_, h) => h.reason ?? '' },
                { title: 'Signed', render: (_, h) => `${h.by}, ${formatDateTime(h.at)}` },
              ]}
            />
          ),
        }}
        columns={[
          { title: 'Category', render: (_, r) => <>{r.categoryCode} — {r.categoryName} {!r.categoryActive && <Tag>INACTIVE</Tag>}</> },
          { title: 'Inventory account', render: (_, r) => (r.accountCode ? `${r.accountCode} ${r.accountName}` : <Tag color="red">NOT MAPPED</Tag>) },
          { title: 'Own stock value', align: 'right', render: (_, r) => formatPKR(r.stockValue) },
          {
            title: '',
            render: (_, r) => manage && (
              <Button type="link" onClick={() => { setEditing(r); setAccountId(undefined); setIdemKey(newIdempotencyKey()); }}>
                {r.accountId ? 'Change account' : 'Map'}
              </Button>
            ),
          },
        ]}
      />
      <ESignModal
        open={Boolean(editing)}
        title={`${remap ? 'Change' : 'Map'} inventory account: ${editing?.categoryCode ?? ''}`}
        meaning="APPROVED"
        summary={moves
          ? `${editing?.categoryCode} holds ${formatPKR(editing?.stockValue)} of own stock on ${editing?.accountCode}. A reclassification journal dated today moves it to the new account.`
          : 'Stock of this category will be posted to the account you choose.'}
        okText={remap ? 'Change account' : 'Map'}
        onCancel={() => setEditing(null)}
        onSubmit={async (r) => {
          if (!editing) return;
          if (!accountId) throw new Error('Choose the inventory account');
          await api('/fin/inventory-accounts/map', {
            method: 'POST',
            idempotencyKey: idemKey,
            body: { itemCategoryId: editing.itemCategoryId, accountId, signature: r.signature },
          });
          void message.success(`${editing.categoryCode} mapped`);
          setEditing(null);
          await qc.invalidateQueries({ queryKey });
        }}
      >
        <Descriptions size="small" column={1} style={{ marginBottom: 12 }}>
          <Descriptions.Item label="Current account">{editing?.accountCode ? `${editing.accountCode} ${editing.accountName}` : 'none'}</Descriptions.Item>
        </Descriptions>
        <Typography.Text>New account (active, postable asset account)</Typography.Text>
        <RefSelect path="/fin/accounts" params={{ active: 'active' }} value={accountId} onChange={setAccountId} aria-label="New inventory account" />
      </ESignModal>
    </>
  );
}
