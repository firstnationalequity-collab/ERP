import { useState } from 'react';
import { Alert, App, Button, Col, DatePicker, Form, Input, Modal, Row, Space } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import { CreateManualJournal, type JournalEntryDetailDto } from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { ReasonModal } from '../../components/ReasonModal';
import { RefSelect } from '../../components/RefSelect';
import { companyToday } from '../../lib/format';

type Draft = Omit<CreateManualJournal, 'date'> & { date: Dayjs };

export function ManualJournalForm({ onClose, onCreated }: { onClose(): void; onCreated(id: string): void }) {
  const [form] = Form.useForm<Draft>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const query = useQueryClient();
  async function create(values: Draft) {
    setBusy(true);
    setError(undefined);
    try {
      const body = CreateManualJournal.parse({
        ...values, date: values.date.format('YYYY-MM-DD'),
        lines: values.lines.map((line) => ({ ...line, debit: line.debit || '0', credit: line.credit || '0' })),
      });
      const row = await api<JournalEntryDetailDto>('/fin/manual-journals', { method: 'POST', body });
      await query.invalidateQueries({ queryKey: ['fin', 'journals'] });
      onCreated(row.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open width={1000} title="New journal voucher" onCancel={onClose} okText="Save draft" confirmLoading={busy} onOk={() => form.submit()}>
      {error && <Alert type="error" message={error} showIcon />}
      <Form form={form} layout="vertical" initialValues={{ date: dayjs(companyToday()), lines: [{}, {}] }} onFinish={create}>
        <Form.Item name="date" label="Journal date" rules={[{ required: true }]}><DatePicker format="DD-MM-YYYY" /></Form.Item>
        <Form.Item name="narration" label="Narration" rules={[{ required: true, min: 3 }]}><Input maxLength={500} /></Form.Item>
        <Form.List name="lines">
          {(fields, { add, remove }) => <>
            {fields.map(({ key, name }) => (
              <Row key={key} gutter={10} align="top">
                <Col xs={24} md={10}><Form.Item name={[name, 'accountId']} label={`Line ${name + 1} account`} rules={[{ required: true }]}>
                  <RefSelect path="/fin/accounts" params={{ manualPosting: 'true' }} onChange={() => {}} />
                </Form.Item></Col>
                <Col xs={12} md={5}><Form.Item name={[name, 'debit']} label="Debit (PKR)"><Input inputMode="decimal" /></Form.Item></Col>
                <Col xs={12} md={5}><Form.Item name={[name, 'credit']} label="Credit (PKR)"><Input inputMode="decimal" /></Form.Item></Col>
                <Col xs={24} md={4}><Button style={{ marginTop: 30 }} disabled={fields.length <= 2} onClick={() => remove(name)}>Remove</Button></Col>
                <Col xs={24} md={8}><Form.Item name={[name, 'costCenterId']} label="Cost centre"><RefSelect path="/fin/cost-centers" onChange={() => {}} /></Form.Item></Col>
                <Col xs={24} md={8}><Form.Item name={[name, 'customerId']} label="Customer"><RefSelect path="/master/customers" onChange={() => {}} /></Form.Item></Col>
                <Col xs={24} md={8}><Form.Item name={[name, 'vendorId']} label="Vendor"><RefSelect path="/master/vendors" onChange={() => {}} /></Form.Item></Col>
                <Col span={24}><Form.Item name={[name, 'narration']} label="Line description"><Input maxLength={500} /></Form.Item></Col>
              </Row>
            ))}
            <Button onClick={() => add()} disabled={fields.length >= 250}>Add line</Button>
          </>}
        </Form.List>
      </Form>
    </Modal>
  );
}

export function JournalActions({ journal }: { journal: JournalEntryDetailDto }) {
  const { can, user } = useAuth();
  const query = useQueryClient();
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<'approve' | 'reject' | 'reverse'>();
  const [cancelling, setCancelling] = useState(false);
  const [reverseDate, setReverseDate] = useState<Dayjs | null>(dayjs(companyToday()));
  async function request(path: string, body?: unknown) {
    await api(path, { method: 'POST', body, idempotencyKey: newIdempotencyKey() });
    await query.invalidateQueries({ queryKey: ['fin', 'journals'] });
  }
  async function change(verb: 'submit' | 'post') {
    setBusy(true);
    try {
      await request(`/fin/manual-journals/${journal.id}/${verb}`);
    } catch (err) {
      void message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  const draft = journal.status === 'DRAFT';
  const review = draft && journal.approvalStatus === 'PENDING' && journal.createdBy !== user?.id && can('fin.journal.approve');
  // Owner 03-12 (0071): the creator or the Finance Manager cancels a DRAFT voucher with a reason.
  const cancellable = draft && !journal.reversalOf && (can('fin.journal.approve') || (journal.createdBy === user?.id && can('fin.journal.manage')));
  const reverse = journal.status === 'POSTED' && !journal.reversalOf && can('fin.journal.reverse');
  return (
    <Space wrap style={{ marginTop: 16 }}>
      {draft && can('fin.journal.manage') && journal.approvalStatus !== 'PENDING' && (
        journal.approvalStatus === 'APPROVED'
          ? <Button loading={busy} onClick={() => void change('post')}>Post</Button>
          : <Button loading={busy} onClick={() => void change('submit')}>Submit for approval</Button>
      )}
      {cancellable && <Button danger onClick={() => setCancelling(true)}>Cancel voucher</Button>}
      <ReasonModal open={cancelling} title={`Cancel ${journal.docNo}`} text="A cancelled voucher never posts." reasonRequired danger okText="Cancel voucher"
        onCancel={() => setCancelling(false)} onSubmit={async (reason) => {
          await request(`/fin/manual-journals/${journal.id}/cancel`, { reason });
          setCancelling(false);
        }} />
      {review && <><Button onClick={() => setAction('approve')}>Approve</Button><Button danger onClick={() => setAction('reject')}>Reject</Button></>}
      {reverse && <>
        <DatePicker aria-label="Reversal date" format="DD-MM-YYYY" value={reverseDate} onChange={setReverseDate} />
        <Button danger disabled={!reverseDate} onClick={() => setAction('reverse')}>Reverse</Button>
      </>}
      {action && <ESignModal open title={`${action[0]!.toUpperCase()}${action.slice(1)} ${journal.docNo}`}
        meaning={action === 'approve' ? 'APPROVED' : action === 'reject' ? 'REJECTED' : 'REVERSED'}
        onCancel={() => setAction(undefined)} onSubmit={async ({ signature }) => {
          await (action === 'reverse'
            ? request(`/fin/manual-journals/${journal.id}/reverse`, { date: reverseDate?.format('YYYY-MM-DD'), signature })
            : request(`/core/approvals/${journal.approvalId}/${action}`, { signature }));
          setAction(undefined);
        }} />}
    </Space>
  );
}
