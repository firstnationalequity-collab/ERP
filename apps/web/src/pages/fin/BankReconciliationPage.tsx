// Bank reconciliation (FIN-02, owner 2026-12-05; 0108). Per bank account: statement lines (imported from a CSV or
// typed), matched to posted book lines (auto by amount + reference, or by hand); a reconciliation per month shows the
// bank balance and the book balance with their reconciling items; the Finance Manager locks a reconciled month.
// Nothing here posts: a bank charge on the statement is booked by a journal voucher, then matched.
import { useState } from 'react';
import { Alert, App, Button, Card, Col, Descriptions, Input, Modal, Row, Select, Space, Switch, Table, Tabs, Tag, Typography } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  BankAccountDto,
  BookLineDto,
  ReconciliationDto,
  ReconciliationStatementDto,
  StatementLineDto,
  StatementLineInput,
} from '@albert/shared';
import { api, errorText, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { ESignModal } from '../../components/ESignModal';
import { PageHeader } from '../../components/PageHeader';
import { ReasonModal } from '../../components/ReasonModal';
import { formatDate, formatDateTime, formatDecimal } from '../../lib/format';

const money = (v: string) => (v.startsWith('-') ? <Typography.Text type="danger">{formatDecimal(v, 2)}</Typography.Text> : formatDecimal(v, 2));
/** Exact money arithmetic in paisa (amounts have at most 2 decimals): never JS floats. */
export function cents(v: string): bigint {
  const neg = v.trim().startsWith('-');
  const [whole = '0', frac = ''] = v.trim().replace(/^[-+]/, '').split('.');
  const c = BigInt(whole || '0') * 100n + BigInt((frac + '00').slice(0, 2));
  return neg ? -c : c;
}
export function fromCents(c: bigint): string {
  const a = c < 0n ? -c : c;
  return `${c < 0n ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}
const total = (rows: { amount: string }[]) => fromCents(rows.reduce((t, r) => t + cents(r.amount), 0n));

/** One CSV row: date (DD-MM-YYYY or YYYY-MM-DD), description, reference, amount (+ in, − out). Quoted fields allowed. */
export function parseStatementCsv(text: string): { lines: StatementLineInput[]; errors: string[] } {
  const lines: StatementLineInput[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim()) return;
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let k = 0; k < raw.length; k += 1) {
      const ch = raw[k]!;
      if (ch === '"') {
        if (quoted && raw[k + 1] === '"') { cur += '"'; k += 1; } else quoted = !quoted;
      } else if (ch === ',' && !quoted) { cells.push(cur); cur = ''; } else cur += ch;
    }
    cells.push(cur);
    const [date = '', description = '', reference = '', amount = ''] = cells.map((c) => c.trim());
    if (i === 0 && !/\d/.test(date)) return; // header row
    const iso = /^\d{2}-\d{2}-\d{4}$/.test(date) ? date.split('-').reverse().join('-') : date;
    const amt = amount.replace(/,/g, '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) errors.push(`Row ${i + 1}: date "${date}" (use DD-MM-YYYY)`);
    else if (!/^-?\d{1,16}(\.\d{1,2})?$/.test(amt) || !/[1-9]/.test(amt)) errors.push(`Row ${i + 1}: amount "${amount}"`);
    else if (!description) errors.push(`Row ${i + 1}: description is empty`);
    else lines.push({ txnDate: iso, description, reference: reference || null, amount: amt });
  });
  return { lines, errors };
}

export function BankReconciliationPage() {
  const { can } = useAuth();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const reconcile = can('fin.bank.reconcile');
  const lock = can('fin.bank.lock');
  const accounts = useQuery({ queryKey: ['fin', 'bank', 'accounts'], queryFn: () => api<BankAccountDto[]>('/fin/bank/accounts') });
  const [chosen, setChosen] = useState<string | undefined>();
  const accountId = chosen ?? accounts.data?.[0]?.id;
  const account = accounts.data?.find((a) => a.id === accountId);
  const [unmatchedOnly, setUnmatchedOnly] = useState(true);
  const [pickedStatement, setPickedStatement] = useState<string[]>([]);
  const [pickedBook, setPickedBook] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [csv, setCsv] = useState('');
  const [importRef, setImportRef] = useState('');
  const [voiding, setVoiding] = useState<StatementLineDto | null>(null);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [newRec, setNewRec] = useState<{ month: string; statementOpening: string; statementClosing: string; notes: string } | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [locking, setLocking] = useState(false);

  const qs = `accountId=${accountId ?? ''}${unmatchedOnly ? '&unmatched=true' : ''}`;
  const statement = useQuery({ queryKey: ['fin', 'bank', 'statement', qs], enabled: !!accountId, queryFn: () => api<StatementLineDto[]>(`/fin/bank/statement-lines?${qs}`) });
  const book = useQuery({ queryKey: ['fin', 'bank', 'book', qs], enabled: !!accountId, queryFn: () => api<BookLineDto[]>(`/fin/bank/book-lines?${qs}`) });
  const recs = useQuery({ queryKey: ['fin', 'bank', 'recs', accountId], enabled: !!accountId, queryFn: () => api<ReconciliationDto[]>(`/fin/bank/reconciliations?accountId=${accountId}`) });
  const report = useQuery({ queryKey: ['fin', 'bank', 'statement-report', viewing], enabled: !!viewing, queryFn: () => api<ReconciliationStatementDto>(`/fin/bank/reconciliations/${viewing}/statement`) });

  const reload = async () => {
    setPickedStatement([]);
    setPickedBook([]);
    await qc.invalidateQueries({ queryKey: ['fin', 'bank'] });
  };
  const run = async (work: () => Promise<unknown>, done: string) => {
    try {
      await work();
      void message.success(done);
      await reload();
    } catch (err) {
      void message.error(errorText(err));
    }
  };

  const statementPicked = (statement.data ?? []).filter((s) => pickedStatement.includes(s.id));
  const bookPicked = (book.data ?? []).filter((b) => pickedBook.includes(b.journalLineId));
  const pickDiff = fromCents(cents(total(statementPicked)) - cents(total(bookPicked)));
  const pickBalanced = pickDiff === '0.00';
  const parsed = parseStatementCsv(csv);

  const matchTag = (matchId: string | null) => matchId && (
    <Space size={4}><Tag color="green">Matched</Tag>{reconcile && <Button size="small" type="link" onClick={() => setUndoing(matchId)}>Undo</Button>}</Space>
  );

  const matching = (
    <>
      <Space wrap style={{ marginBottom: 12 }}>
        <Switch checked={unmatchedOnly} onChange={setUnmatchedOnly} /> Unmatched only
        {reconcile && <Button onClick={() => run(async () => {
          const r = await api<{ matched: number; reversalPairs: number }>('/fin/bank/matches/auto', { method: 'POST', body: { accountId }, idempotencyKey: newIdempotencyKey() });
          void message.info(`${r.matched} matched by amount and reference; ${r.reversalPairs} reversal pair(s)`);
        }, 'Auto-match done')}>Auto-match</Button>}
        {reconcile && <Button type="primary" disabled={statementPicked.length + bookPicked.length === 0 || !pickBalanced}
          onClick={() => run(() => api('/fin/bank/matches', { method: 'POST', body: { accountId, statementLineIds: pickedStatement, journalLineIds: pickedBook }, idempotencyKey: newIdempotencyKey() }), 'Matched')}>
          Match selected
        </Button>}
        {reconcile && (statementPicked.length + bookPicked.length > 0) && (
          <Typography.Text type={pickBalanced ? 'success' : 'danger'}>
            Statement {formatDecimal(total(statementPicked))} · Book {formatDecimal(total(bookPicked))} · Difference {formatDecimal(pickDiff)}
          </Typography.Text>
        )}
        {reconcile && <Button onClick={() => setImporting(true)}>Import / enter statement lines</Button>}
      </Space>
      <Row gutter={12}>
        <Col xs={24} xl={12}>
          <Card size="small" title="Bank statement">
            <Table<StatementLineDto>
              size="small" rowKey="id" loading={statement.isLoading} dataSource={statement.data ?? []} pagination={{ pageSize: 50 }}
              locale={{ emptyText: statement.error ? errorText(statement.error) : 'No statement lines' }}
              rowSelection={reconcile ? {
                selectedRowKeys: pickedStatement, onChange: (k) => setPickedStatement(k.map(String)),
                getCheckboxProps: (r) => ({ disabled: r.status !== 'ACTIVE' || !!r.matchId }),
              } : undefined}
              columns={[
                { title: 'Date', render: (_, r) => formatDate(r.txnDate) },
                { title: 'Description', render: (_, r) => <>{r.description}{r.reference && <Typography.Text type="secondary"> · {r.reference}</Typography.Text>}</> },
                { title: 'Amount', align: 'right', render: (_, r) => money(r.amount) },
                { title: '', render: (_, r) => (r.status === 'VOIDED' ? <Tag title={r.voidReason ?? ''}>Voided</Tag> : matchTag(r.matchId)
                  || (reconcile && <Button size="small" type="link" danger onClick={() => setVoiding(r)}>Void</Button>)) },
              ]}
            />
          </Card>
        </Col>
        <Col xs={24} xl={12}>
          <Card size="small" title="Book (posted lines on the bank account)">
            <Table<BookLineDto>
              size="small" rowKey="journalLineId" loading={book.isLoading} dataSource={book.data ?? []} pagination={{ pageSize: 50 }}
              locale={{ emptyText: book.error ? errorText(book.error) : 'No book lines' }}
              rowSelection={reconcile ? {
                selectedRowKeys: pickedBook, onChange: (k) => setPickedBook(k.map(String)), getCheckboxProps: (r) => ({ disabled: !!r.matchId }),
              } : undefined}
              columns={[
                { title: 'Date', render: (_, r) => formatDate(r.entryDate) },
                { title: 'Journal', render: (_, r) => <>{r.docNo} <Typography.Text type="secondary">{r.references.filter((x) => x !== r.docNo).join(' · ')}</Typography.Text></> },
                { title: 'Narration', dataIndex: 'narration' },
                { title: 'Amount', align: 'right', render: (_, r) => money(r.amount) },
                { title: '', render: (_, r) => matchTag(r.matchId) },
              ]}
            />
          </Card>
        </Col>
      </Row>
    </>
  );

  const rep = report.data;
  const itemTable = (title: string, rows: { key: string; date: string; text: string; amount: string }[]) => (
    <Table size="small" rowKey="key" pagination={false} title={() => title} dataSource={rows} locale={{ emptyText: 'None' }}
      columns={[
        { title: 'Date', render: (_, r) => formatDate(r.date), width: 110 },
        { title: 'Item', dataIndex: 'text' },
        { title: 'Amount', align: 'right', render: (_, r) => money(r.amount), width: 160 },
      ]} />
  );
  const bookItems = (rows: BookLineDto[]) => rows.map((b) => ({ key: b.journalLineId, date: b.entryDate, text: `${b.docNo} ${b.narration}`, amount: b.amount }));
  const stmtItems = (rows: StatementLineDto[]) => rows.map((s) => ({ key: s.id, date: s.txnDate, text: `${s.description}${s.reference ? ` · ${s.reference}` : ''}`, amount: s.amount }));

  const reconciliations = (
    <>
      {reconcile && <Button style={{ marginBottom: 12 }} onClick={() => setNewRec({ month: '', statementOpening: '', statementClosing: '', notes: '' })}>New month</Button>}
      <Table<ReconciliationDto>
        size="small" rowKey="id" loading={recs.isLoading} dataSource={recs.data ?? []} pagination={{ pageSize: 24 }}
        locale={{ emptyText: recs.error ? errorText(recs.error) : 'No reconciliations yet' }}
        columns={[
          { title: 'Month', render: (_, r) => formatDate(r.month).slice(3) },
          { title: 'Statement opening', align: 'right', render: (_, r) => money(r.statementOpening) },
          { title: 'Statement closing', align: 'right', render: (_, r) => money(r.statementClosing) },
          { title: 'Status', render: (_, r) => <Tag color={r.status === 'LOCKED' ? 'blue' : undefined}>{r.status}</Tag> },
          { title: 'Locked', render: (_, r) => r.lockedBy && `${r.lockedBy}, ${formatDateTime(r.lockedAt)}` },
          { title: '', render: (_, r) => <Button type="link" onClick={() => setViewing(r.id)}>Statement</Button> },
        ]}
      />
      <Modal open={!!viewing} width={960} title={rep ? `Reconciliation statement ${rep.reconciliation.accountCode}, month ending ${formatDate(rep.monthEnd)}` : 'Reconciliation statement'}
        onCancel={() => setViewing(null)}
        footer={<Space>
          {lock && rep?.reconciliation.status === 'OPEN' && <Button type="primary" disabled={!rep.canLock} onClick={() => setLocking(true)}>Lock month</Button>}
          <Button onClick={() => setViewing(null)}>Close</Button>
        </Space>}>
        {report.error && <Alert type="error" message={errorText(report.error)} />}
        {rep && (
          <Space direction="vertical" style={{ width: '100%' }}>
            {rep.problems.map((p) => <Alert key={p} type={rep.reconciliation.status === 'LOCKED' ? 'info' : 'warning'} message={p} />)}
            <Descriptions size="small" bordered column={2}>
              <Descriptions.Item label="Statement opening">{money(rep.reconciliation.statementOpening)}</Descriptions.Item>
              <Descriptions.Item label="Statement lines in the month">{money(rep.statementLinesTotal)}</Descriptions.Item>
              <Descriptions.Item label="Computed closing">{money(rep.statementComputedClosing)}</Descriptions.Item>
              <Descriptions.Item label="Balance per bank (closing)">{money(rep.bankBalance)}</Descriptions.Item>
            </Descriptions>
            {itemTable('Add: deposits in transit (in the books, not yet on the statement)', bookItems(rep.depositsInTransit))}
            {itemTable('Less: outstanding payments (in the books, not yet on the statement)', bookItems(rep.outstandingPayments))}
            <Typography.Text strong>Adjusted bank balance: {formatDecimal(rep.adjustedBankBalance)}</Typography.Text>
            <Typography.Text strong>Balance per books: {formatDecimal(rep.bookBalance)}</Typography.Text>
            {itemTable('Add: receipts on the statement, not yet booked', stmtItems(rep.unbookedReceipts))}
            {itemTable('Less: charges / debits on the statement, not yet booked (book them by journal voucher, then match)', stmtItems(rep.unbookedPayments))}
            <Typography.Text strong>Adjusted book balance: {formatDecimal(rep.adjustedBookBalance)}</Typography.Text>
            <Typography.Text strong type={rep.difference === '0.00' ? 'success' : 'danger'}>Difference: {formatDecimal(rep.difference)}</Typography.Text>
          </Space>
        )}
      </Modal>
    </>
  );

  return (
    <>
      <PageHeader title="Bank reconciliation">
        Statement lines are matched to posted lines of the bank account. The statement shows the bank balance and the book
        balance with their reconciling items; a reconciled month is locked by the Finance Manager, after which nothing dated
        in it changes on that account.
      </PageHeader>
      <Space style={{ marginBottom: 12 }} wrap>
        <Select style={{ width: 320 }} placeholder="Bank account" value={accountId} onChange={(v) => { setChosen(v); setPickedBook([]); setPickedStatement([]); }}
          options={(accounts.data ?? []).map((a) => ({ value: a.id, label: `${a.code} — ${a.name}` }))} loading={accounts.isLoading} />
        {account?.lockedThrough && <Tag color="blue">Locked through {formatDate(account.lockedThrough)}</Tag>}
      </Space>
      {accounts.error && <Alert type="error" message={errorText(accounts.error)} />}
      {accountId && <Tabs items={[
        { key: 'match', label: 'Statement and matching', children: matching },
        { key: 'recs', label: 'Monthly reconciliations', children: reconciliations },
      ]} />}

      <Modal open={importing} width={760} title="Import / enter statement lines" okText={`Add ${parsed.lines.length} line(s)`}
        okButtonProps={{ disabled: parsed.lines.length === 0 || parsed.errors.length > 0 }}
        onCancel={() => setImporting(false)}
        onOk={() => run(async () => {
          await api('/fin/bank/statement-lines', { method: 'POST', idempotencyKey: newIdempotencyKey(), body: {
            accountId, source: importRef.trim() ? 'IMPORT' : 'MANUAL', importRef: importRef.trim() || null, lines: parsed.lines,
          } });
          setImporting(false);
          setCsv('');
          setImportRef('');
        }, 'Statement lines added')}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            One line per row: date (DD-MM-YYYY), description, reference, amount (+ money in, − money out). Paste from the
            bank&apos;s CSV or choose the file; a header row is skipped.
          </Typography.Text>
          <input type="file" accept=".csv,text/csv,text/plain" aria-label="Statement file" onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            setImportRef(file.name);
            void file.text().then(setCsv);
          }} />
          <Input placeholder="File name or statement number (blank = typed by hand)" value={importRef} onChange={(e) => setImportRef(e.target.value)} />
          <Input.TextArea rows={10} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={'05-10-2026,Cheque deposit,CHQ 1234,250000.00\n12-10-2026,Bank charges,,-1200.00'} />
          {parsed.errors.map((e) => <Alert key={e} type="error" message={e} />)}
          {parsed.lines.length > 0 && <Typography.Text>{parsed.lines.length} line(s), net {formatDecimal(total(parsed.lines))}</Typography.Text>}
        </Space>
      </Modal>

      <Modal open={!!newRec} title="New monthly reconciliation" okText="Create"
        onCancel={() => setNewRec(null)}
        onOk={() => newRec && run(async () => {
          await api('/fin/bank/reconciliations', { method: 'POST', body: {
            accountId, month: `${newRec.month}-01`, statementOpening: newRec.statementOpening.trim() || null,
            statementClosing: newRec.statementClosing.trim(), notes: newRec.notes.trim() || null,
          } });
          setNewRec(null);
        }, 'Reconciliation created')}>
        {newRec && (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Input type="month" aria-label="Month" value={newRec.month} onChange={(e) => setNewRec({ ...newRec, month: e.target.value })} />
            <Input placeholder="Statement opening balance (first reconciliation of the account only)" value={newRec.statementOpening}
              onChange={(e) => setNewRec({ ...newRec, statementOpening: e.target.value })} />
            <Input placeholder="Statement closing balance" value={newRec.statementClosing} onChange={(e) => setNewRec({ ...newRec, statementClosing: e.target.value })} />
            <Input placeholder="Notes" value={newRec.notes} onChange={(e) => setNewRec({ ...newRec, notes: e.target.value })} />
          </Space>
        )}
      </Modal>

      <ReasonModal open={!!voiding} title="Void statement line?" reasonRequired danger okText="Void"
        text={voiding ? `${formatDate(voiding.txnDate)} ${voiding.description} ${formatDecimal(voiding.amount)}. The line stays on record as voided.` : ''}
        onCancel={() => setVoiding(null)}
        onSubmit={async (reason) => {
          await api(`/fin/bank/statement-lines/${voiding!.id}/void`, { method: 'POST', body: { reason }, idempotencyKey: newIdempotencyKey() });
          setVoiding(null);
          await reload();
        }} />
      <ReasonModal open={!!undoing} title="Undo match?" reasonRequired okText="Undo match" text="Its lines become unmatched again."
        onCancel={() => setUndoing(null)}
        onSubmit={async (reason) => {
          await api(`/fin/bank/matches/${undoing!}/undo`, { method: 'POST', body: { reason }, idempotencyKey: newIdempotencyKey() });
          setUndoing(null);
          await reload();
        }} />
      <ESignModal open={locking} title="Lock reconciled month" meaning="APPROVED" okText="Lock"
        summary="After locking, no statement line, match or posting to this bank account dated in the month or earlier can change."
        onCancel={() => setLocking(false)}
        onSubmit={async (r) => {
          await api(`/fin/bank/reconciliations/${viewing!}/lock`, { method: 'POST', body: { signature: r.signature }, idempotencyKey: newIdempotencyKey() });
          void message.success('Month locked');
          setLocking(false);
          await reload();
        }} />
    </>
  );
}
