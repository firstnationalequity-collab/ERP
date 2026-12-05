// Bank reconciliation (FIN-02, owner 2026-12-05; 0108): statement lines per bank account, auto-match (amount +
// reference, reversal pairs), manual match, unmatched lists, the reconciliation statement (bank vs book with their
// reconciling items), locking a reconciled month (Finance Manager, e-signature), and every refusal (service and DB).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import type { Actor } from '../../../core/transition/transition';
import { postJournal, reverseJournal, type JournalEntry, type JournalInput } from '../../../engines/posting';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const j: Record<string, JournalEntry> = {};
let bank = '';
let keyNo = 0;

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const act = (who: string, url: string, body?: object) => call(who, 'post', url, body).set('Idempotency-Key', `bank-test-${++keyNo}`);
function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: (res.body as { error?: { code?: string } }).error?.code }, JSON.stringify(res.body)).toEqual({ status, code });
}
const sign = (password = TEST_PASSWORD) => ({ signature: { meaning: 'APPROVED', password, reason: 'Statement agreed to the books' } });

const post = (who: string, input: JournalInput) => withTransaction({ userId: users[who]!, companyId: '1' }, (tx) => postJournal(tx, actors[who]!, input));
const lc = (event: 'LC_MARGIN_REFUND' | 'LC_BANK_CHARGES' | 'LC_MARGIN_DEPOSIT', date: string, amount: string): JournalInput => ({
  event, sourceType: 'LC', sourceId: '1', date, narration: `${event} test`,
  lines: event === 'LC_MARGIN_REFUND'
    ? [{ role: 'BANK', debit: amount }, { role: 'LC_MARGIN', credit: amount }]
    : [{ role: event === 'LC_BANK_CHARGES' ? 'LC_BANK_CHARGES' : 'LC_MARGIN', debit: amount }, { role: 'BANK', credit: amount }],
});

/** The journal line of an entry on the bank account. */
async function bankLine(entryId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>('SELECT id::text FROM fin.journal_lines WHERE entry_id = $1 AND account_id = $2', [entryId, bank]);
  return rows[0]!.id;
}

/** Run SQL as a user in one transaction (the DB guards); returns the error message, or null when it committed. */
async function asUser(userId: string, work: (c: pg.Client) => Promise<unknown>): Promise<string | null> {
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    await work(client);
    await client.query('COMMIT');
    return null;
  } catch (err) {
    await client.query('ROLLBACK');
    return (err as Error).message;
  }
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['acct', ['ACCOUNTANT']],
    ['fm', ['FINANCE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['ceo', ['CEO']],
  ] as const) {
    users[name] = await createTestUser({ username: `bank_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `bank_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users[name]!));
    actors[name] = { userId: users[name]!, companyId: '1', permissions: new Set(keys) };
  }
  const accounts = await call('acct', 'get', '/fin/bank/accounts');
  expect(accounts.status).toBe(200);
  expect(accounts.body.map((a: { code: string }) => a.code)).toEqual(['1120']);
  bank = accounts.body[0].id as string;

  // October book: +5,000 margin refund; −1,200 bank charge; −3,000 margin deposit (not on the October statement);
  // −700 charge posted and reversed. Book balance 31-10-2026: 800.00.
  j.refund = await post('acct', lc('LC_MARGIN_REFUND', '2026-10-05', '5000.00'));
  j.charge = await post('acct', lc('LC_BANK_CHARGES', '2026-10-10', '1200.00'));
  j.deposit = await post('acct', lc('LC_MARGIN_DEPOSIT', '2026-10-28', '3000.00'));
  j.wrong = await post('acct', lc('LC_BANK_CHARGES', '2026-10-20', '700.00'));
  j.wrongRev = await withTransaction({ userId: users.fm!, companyId: '1' }, (tx) =>
    reverseJournal(tx, actors.fm!, { entryId: j.wrong!.id, date: '2026-10-21', reason: 'charged twice' }));
});

afterAll(async () => {
  await client.end();
});

describe('bank reconciliation (owner 2026-12-05, FIN-02)', () => {
  it('imports lines, auto- and manual-matches, reports the reconciling items and locks the reconciled month', async () => {
    // Statement lines: only the Accountant; only a bank account; never in the future; never zero.
    const line = (txnDate: string, amount: string, description: string, reference: string | null = null) => ({ txnDate, amount, description, reference });
    expectError(await act('store', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-10-06', '1', 'x')] }), 403, 'FORBIDDEN');
    const cash = (await client.query<{ id: string }>(`SELECT id::text FROM fin.accounts WHERE code = '1110'`)).rows[0]!.id;
    expectError(await act('acct', '/fin/bank/statement-lines', { accountId: cash, source: 'MANUAL', lines: [line('2026-10-06', '1', 'x')] }), 400, 'VALIDATION_FAILED');
    expectError(await act('acct', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-12-01', '1', 'x')] }), 400, 'VALIDATION_FAILED');
    expectError(await act('acct', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-10-06', '0.00', 'x')] }), 400, 'VALIDATION_FAILED');

    const imported = await act('acct', '/fin/bank/statement-lines', {
      accountId: bank, source: 'IMPORT', importRef: 'HBL-OCT-2026.csv', lines: [
        line('2026-10-06', '5000.00', `LC margin refund ${j.refund!.docNo}`),
        line('2026-10-12', '-1200.00', 'Charges LC opening'),
        line('2026-10-15', '-99.00', 'Typed twice'),
      ],
    });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const [s1, s2, typo] = imported.body as { id: string; status: string; source: string }[];
    expect([s1!.status, s1!.source]).toEqual(['ACTIVE', 'IMPORT']);
    // A wrong line is voided with a reason, never deleted.
    expectError(await act('acct', `/fin/bank/statement-lines/${typo!.id}/void`, {}), 400, 'VALIDATION_FAILED');
    expect((await act('acct', `/fin/bank/statement-lines/${typo!.id}/void`, { reason: 'Typed twice' })).body.status).toBe('VOIDED');
    expectError(await act('acct', `/fin/bank/statement-lines/${typo!.id}/void`, { reason: 'Again' }), 409, 'INVALID_TRANSITION');

    // Auto-match: S1 ↔ refund by amount + journal number; the charge and its reversal pair up; S2 has no reference.
    expectError(await act('store', '/fin/bank/matches/auto', { accountId: bank }), 403, 'FORBIDDEN');
    const auto = await act('acct', '/fin/bank/matches/auto', { accountId: bank });
    expect(auto.body).toEqual({ matched: 1, reversalPairs: 1 });
    expect((await act('acct', '/fin/bank/matches/auto', { accountId: bank })).body).toEqual({ matched: 0, reversalPairs: 0 });

    // Manual match: totals must agree; a line is in one match only.
    const [charge, deposit, refund] = [await bankLine(j.charge!.id), await bankLine(j.deposit!.id), await bankLine(j.refund!.id)];
    expectError(await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [s2!.id], journalLineIds: [deposit] }), 422, 'MATCH_AMOUNT_MISMATCH');
    expectError(await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [s2!.id], journalLineIds: [refund] }), 409, 'IN_USE');
    expectError(await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [typo!.id], journalLineIds: [] }), 400, 'VALIDATION_FAILED');
    const manual = await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [s2!.id], journalLineIds: [charge] });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    // A matched statement line is not voided.
    expectError(await act('acct', `/fin/bank/statement-lines/${s2!.id}/void`, { reason: 'Mistake' }), 409, 'IN_USE');

    // Unmatched lists: no statement line; the margin deposit in the book.
    const unmatchedStatement = await call('ceo', 'get', `/fin/bank/statement-lines?accountId=${bank}&unmatched=true`);
    expect(unmatchedStatement.status).toBe(200);
    expect(unmatchedStatement.body).toEqual([]);
    const unmatchedBook = await call('acct', 'get', `/fin/bank/book-lines?accountId=${bank}&unmatched=true`);
    expect(unmatchedBook.body.map((b: { journalLineId: string; amount: string }) => [b.journalLineId, b.amount])).toEqual([[deposit, '-3000.00']]);

    // Reconciliation: the first one states its opening; one per account and month.
    expectError(await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-10-01', statementClosing: '3650.00' }), 400, 'VALIDATION_FAILED');
    expectError(await act('store', '/fin/bank/reconciliations', { accountId: bank, month: '2026-10-01', statementOpening: '0', statementClosing: '3650.00' }), 403, 'FORBIDDEN');
    const oct = await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-10-01', statementOpening: '0.00', statementClosing: '3650.00' });
    expect(oct.status, JSON.stringify(oct.body)).toBe(201);
    expect(oct.body.status).toBe('OPEN');
    expectError(await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-10-01', statementOpening: '0', statementClosing: '1' }), 409, 'ALREADY_EXISTS');
    expectError(await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2027-01-01', statementClosing: '1' }), 400, 'VALIDATION_FAILED');

    // The statement line for the 150.00 bank fee is missing: opening + lines ≠ closing; not lockable.
    let st = await call('acct', 'get', `/fin/bank/reconciliations/${oct.body.id}/statement`);
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ monthEnd: '2026-10-31', statementLinesTotal: '3800.00', statementComputedClosing: '3800.00', bankBalance: '3650.00', bookBalance: '800.00', canLock: false });
    expect(st.body.problems[0]).toMatch(/not the closing balance/);
    expectError(await act('acct', `/fin/bank/reconciliations/${oct.body.id}/lock`, sign()), 403, 'FORBIDDEN');
    expectError(await act('fm', `/fin/bank/reconciliations/${oct.body.id}/lock`, sign()), 422, 'RECONCILIATION_NOT_BALANCED');

    const fee = await act('acct', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-10-31', '-150.00', 'Bank fee', 'SC-1031')] });
    expect(fee.status).toBe(201);
    st = await call('acct', 'get', `/fin/bank/reconciliations/${oct.body.id}/statement`);
    expect(st.body).toMatchObject({
      statementComputedClosing: '3650.00', bankBalance: '3650.00', adjustedBankBalance: '650.00',
      bookBalance: '800.00', adjustedBookBalance: '650.00', difference: '0.00', depositsInTransit: [], unbookedReceipts: [], canLock: true, problems: [],
    });
    expect(st.body.outstandingPayments.map((b: { journalLineId: string }) => b.journalLineId)).toEqual([deposit]);
    expect(st.body.unbookedPayments.map((s: { amount: string }) => s.amount)).toEqual(['-150.00']);

    // An earlier reconciliation (September) is locked first.
    const sep = await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-09-01', statementOpening: '0.00', statementClosing: '0.00' });
    expect(sep.status).toBe(201);
    expectError(await act('fm', `/fin/bank/reconciliations/${oct.body.id}/lock`, sign()), 409, 'INVALID_TRANSITION');
    expectError(await act('fm', `/fin/bank/reconciliations/${sep.body.id}/lock`, sign('wrong-password')), 403, 'ESIGN_FAILED');
    expect((await act('fm', `/fin/bank/reconciliations/${sep.body.id}/lock`, sign())).status).toBe(200);
    // November has not ended.
    expectError(await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-11-01', statementOpening: '1.00', statementClosing: '0' }), 400, 'VALIDATION_FAILED');
    const nov = await act('acct', '/fin/bank/reconciliations', { accountId: bank, month: '2026-11-01', statementClosing: '0.00' });
    expect(nov.body.statementOpening).toBe('3650.00');

    const locked = await act('fm', `/fin/bank/reconciliations/${oct.body.id}/lock`, sign());
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);
    expect(locked.body.reconciliation).toMatchObject({ status: 'LOCKED', bookBalance: '800.00' });
    expect(locked.body.problems).toEqual(['The month is locked']);
    expectError(await act('fm', `/fin/bank/reconciliations/${oct.body.id}/lock`, sign()), 409, 'RECONCILIATION_LOCKED');
    expectError(await act('fm', `/fin/bank/reconciliations/${nov.body.id}/lock`, sign()), 400, 'VALIDATION_FAILED');
    expect((await call('acct', 'get', '/fin/bank/accounts')).body[0].lockedThrough).toBe('2026-10-31');

    // Nothing dated in the locked month changes on the account.
    expectError(await call('acct', 'patch', `/fin/bank/reconciliations/${oct.body.id}`, { statementClosing: '1.00' }), 409, 'RECONCILIATION_LOCKED');
    expectError(await act('acct', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-10-30', '5.00', 'Late')] }), 409, 'RECONCILIATION_LOCKED');
    expectError(await act('acct', `/fin/bank/statement-lines/${fee.body[0].id}/void`, { reason: 'Mistake' }), 409, 'RECONCILIATION_LOCKED');
    expectError(await act('acct', `/fin/bank/matches/${manual.body.matchId}/undo`, { reason: 'Mistake' }), 409, 'RECONCILIATION_LOCKED');
    await expect(post('acct', lc('LC_BANK_CHARGES', '2026-10-31', '10.00'))).rejects.toMatchObject({ code: 'RECONCILIATION_LOCKED' });
    // A later date posts.
    await post('acct', lc('LC_BANK_CHARGES', '2026-11-03', '10.00'));

    // November: the margin deposit clears; a match is undone with a reason and its lines are free again.
    const nov2 = await act('acct', '/fin/bank/statement-lines', { accountId: bank, source: 'MANUAL', lines: [line('2026-11-02', '-3000.00', 'LC margin')] });
    const late = await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [nov2.body[0].id], journalLineIds: [deposit] });
    expect(late.status).toBe(201);
    expectError(await act('acct', `/fin/bank/matches/${late.body.matchId}/undo`, {}), 400, 'VALIDATION_FAILED');
    expect((await act('acct', `/fin/bank/matches/${late.body.matchId}/undo`, { reason: 'Wrong line' })).body.status).toBe('UNDONE');
    expectError(await act('acct', `/fin/bank/matches/${late.body.matchId}/undo`, { reason: 'Again' }), 409, 'INVALID_TRANSITION');
    expect((await act('acct', '/fin/bank/matches', { accountId: bank, statementLineIds: [nov2.body[0].id], journalLineIds: [deposit] })).status).toBe(201);

    // Reads: fin.view; the list carries who locked.
    const list = await call('ceo', 'get', `/fin/bank/reconciliations?accountId=${bank}`);
    expect(list.body.map((r: { month: string; status: string }) => [r.month, r.status])).toEqual([['2026-11-01', 'OPEN'], ['2026-10-01', 'LOCKED'], ['2026-09-01', 'LOCKED']]);
    expect(list.body[1].lockedBy).toBeTruthy();
    expectError(await call('store', 'get', '/fin/bank/accounts'), 403, 'FORBIDDEN');
  });

  it('the database refuses what the service refuses', async () => {
    // Only fin.bank.reconcile writes statement lines; a line never changes and is never deleted.
    expect(await asUser(users.store!, (c) => c.query(
      `INSERT INTO fin.bank_statement_lines (account_id, txn_date, description, amount, source, status) VALUES ($1, '2026-11-20', 'x', 1, 'MANUAL', 'ACTIVE')`, [bank],
    ))).toMatch(/^FORBIDDEN/);
    const { rows } = await client.query<{ id: string }>(`SELECT id::text FROM fin.bank_statement_lines WHERE txn_date = '2026-11-02'`);
    const lineId = rows[0]!.id;
    expect(await asUser(users.acct!, (c) => c.query('UPDATE fin.bank_statement_lines SET amount = 1 WHERE id = $1', [lineId]))).toMatch(/^RECORD_LOCKED/);
    expect(await asUser(users.acct!, (c) => c.query('DELETE FROM fin.bank_statement_lines WHERE id = $1', [lineId]))).not.toBeNull();
    // A cash account is not a bank account.
    expect(await asUser(users.acct!, (c) => c.query(
      `INSERT INTO fin.bank_statement_lines (account_id, txn_date, description, amount, source, status)
       SELECT id, '2026-11-20', 'x', 1, 'MANUAL', 'ACTIVE' FROM fin.accounts WHERE code = '1110'`,
    ))).toMatch(/^VALIDATION_FAILED/);

    // A match whose sides differ fails at commit.
    const { rows: free } = await client.query<{ id: string }>(
      `SELECT l.id::text FROM fin.journal_lines l WHERE l.account_id = $1
        AND NOT EXISTS (SELECT FROM fin.bank_match_lines m WHERE m.journal_line_id = l.id AND m.is_active) LIMIT 1`, [bank],
    );
    expect(await asUser(users.acct!, async (c) => {
      const s = await c.query<{ id: string }>(
        `INSERT INTO fin.bank_statement_lines (account_id, txn_date, description, amount, source, status) VALUES ($1, '2026-11-25', 'Odd', 77, 'MANUAL', 'ACTIVE') RETURNING id`, [bank]);
      await c.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('fin.bank_statement_lines', $1, NULL, 'ACTIVE', $2)`, [s.rows[0]!.id, users.acct]);
      const m = await c.query<{ id: string }>(`INSERT INTO fin.bank_matches (account_id, kind, status, match_date) VALUES ($1, 'MANUAL', 'ACTIVE', '2026-11-25') RETURNING id`, [bank]);
      await c.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('fin.bank_matches', $1, NULL, 'ACTIVE', $2)`, [m.rows[0]!.id, users.acct]);
      await c.query('INSERT INTO fin.bank_match_lines (match_id, statement_line_id) VALUES ($1, $2)', [m.rows[0]!.id, s.rows[0]!.id]);
      await c.query('INSERT INTO fin.bank_match_lines (match_id, journal_line_id) VALUES ($1, $2)', [m.rows[0]!.id, free[0]!.id]);
    })).toMatch(/^MATCH_AMOUNT_MISMATCH/);

    // A locked reconciliation never changes; only fin.bank.lock locks; a locked month takes no new reconciliation.
    expect(await asUser(users.fm!, (c) => c.query(`UPDATE fin.bank_reconciliations SET notes = 'x' WHERE month = '2026-10-01'`))).toMatch(/^RECONCILIATION_LOCKED/);
    expect(await asUser(users.acct!, (c) => c.query(
      `UPDATE fin.bank_reconciliations SET status = 'LOCKED', book_balance = 0, locked_by = $1, locked_at = now(), esign_id = 1 WHERE month = '2026-11-01'`, [users.acct],
    ))).toMatch(/^FORBIDDEN/);
    expect(await asUser(users.acct!, (c) => c.query(
      `INSERT INTO fin.bank_reconciliations (account_id, month, statement_opening, statement_closing, status) VALUES ($1, '2026-08-01', 0, 0, 'OPEN')`, [bank],
    ))).toMatch(/^RECONCILIATION_LOCKED/);
  });
});
