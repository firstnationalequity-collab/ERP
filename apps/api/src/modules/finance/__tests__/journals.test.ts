// Journals API (M2 task 7): read only, fin.view. Journals are written by engines/posting; there is no write route.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction, type Tx } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import type { Actor } from '../../../core/transition/transition';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { postJournal, reverseJournal, type JournalEntry } from '../../../engines/posting';

import { randomUUID } from 'node:crypto';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const entries: Record<string, JournalEntry> = {};

const get = (who: string, url: string) => request(app).get(`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: (res.body as { error?: { code?: string } }).error?.code }).toEqual({ status, code });
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const ids: Record<string, string> = {};
  for (const [who, roleCodes] of [
    ['acc', ['ACCOUNTANT']],
    ['acc2', ['ACCOUNTANT']],
    ['ceo', ['CEO']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['admin', ['SYSTEM_ADMIN']],
    ['store', ['STOREKEEPER']],
    ['fm', ['FINANCE_MANAGER']],
    ['dual', ['ACCOUNTANT', 'FINANCE_MANAGER']],
  ] as const) {
    ids[who] = await createTestUser({ username: `j_${who}`, roleCodes: [...roleCodes] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `j_${who}`, password: TEST_PASSWORD });
    tokens[who] = res.body.accessToken as string;
  }
  // Fiscal periods: FY 2026-27 is seeded by the test setup (test/clock.ts).
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, ids.store!));
  const store: Actor = { userId: ids.store!, companyId: '1', permissions: new Set(keys) };
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.user_id', '1', true), set_config('app.company_id', '1', true)`);
  const category = (await client.query<{ id: string }>(mappedCategorySql('JRNL', 'Journal test stock'))).rows[0]!.id;
  await client.query('COMMIT');
  const as = <T>(work: (tx: Tx) => Promise<T>) =>
    withTransaction({ userId: store.userId, companyId: '1' }, work);
  entries.a = await as((tx) =>
    postJournal(tx, store, {
      event: 'GRN_RECEIPT', sourceType: 'GRN', sourceId: '11', date: '2026-11-10', narration: 'Receipt of paracetamol',
      lines: [{ role: 'INVENTORY', itemCategoryId: category, debit: '1200.50' }, { role: 'GRNI', credit: '1200.50' }],
    }),
  );
  entries.b = await as((tx) =>
    postJournal(tx, store, {
      event: 'MATERIAL_ISSUE', sourceType: 'PROD_ORDER', sourceId: '12', date: '2026-12-02', narration: 'Issue to batch',
      lines: [{ role: 'WIP', debit: '300.00' }, { role: 'INVENTORY', itemCategoryId: category, credit: '300.00' }],
    }),
  );
  entries.rev = await as((tx) => reverseJournal(tx, store, { entryId: entries.b!.id, date: '2026-12-03', reason: 'issued in error' }));
});

afterAll(async () => {
  await client.end();
});

describe('GET /fin/journals', () => {
  it('needs fin.view: Accountant and CEO read; master.view alone or admin keys do not', async () => {
    expect((await get('acc', '/fin/journals')).status).toBe(200);
    expect((await get('ceo', `/fin/journals/${entries.a!.id}`)).status).toBe(200);
    expectError(await get('wm', '/fin/journals'), 403, 'FORBIDDEN');
    expectError(await get('admin', `/fin/journals/${entries.a!.id}`), 403, 'FORBIDDEN');
  });

  it('lists newest first with totals and filters by status, event, kind, source, date and text', async () => {
    const all = await get('acc', '/fin/journals');
    expect(all.body).toMatchObject({ total: 3, page: 1 });
    expect(all.body.items.map((e: { id: string }) => e.id)).toEqual([entries.rev!.id, entries.b!.id, entries.a!.id]);
    expect(all.body.items[2]).toMatchObject({ docNo: entries.a!.docNo, total: '1200.50', status: 'POSTED', event: 'GRN_RECEIPT' });
    expect(all.body.items.map((e: { total: string }) => e.total)).toEqual(['300.00', '300.00', '1200.50']);
    const ids = async (qs: string) => (await get('acc', `/fin/journals?${qs}`)).body.items.map((e: { id: string }) => e.id);
    expect(await ids('status=REVERSED')).toEqual([entries.b!.id]);
    expect(await ids('event=GRN_RECEIPT')).toEqual([entries.a!.id]);
    expect(await ids('kind=MANUAL')).toEqual([]);
    expect(await ids('sourceType=PROD_ORDER&sourceId=12')).toEqual([entries.rev!.id, entries.b!.id]);
    expect(await ids('dateFrom=2026-12-01&dateTo=2026-12-02')).toEqual([entries.b!.id]);
    expect(await ids('search=paracetamol')).toEqual([entries.a!.id]);
    expect(await ids(`search=${entries.rev!.docNo}`)).toEqual([entries.rev!.id]);
    expect(await ids('pageSize=1&page=2')).toEqual([entries.b!.id]);
    expectError(await get('acc', '/fin/journals?dateFrom=2026-12-02&dateTo=2026-12-01'), 400, 'VALIDATION_FAILED');
    expectError(await get('acc', '/fin/journals?status=OPEN'), 400, 'VALIDATION_FAILED');
  });

  it('shows one entry with its lines and accounts; reversal links both ways; 404 for an unknown id', async () => {
    const res = await get('acc', `/fin/journals/${entries.b!.id}`);
    expect(res.body).toMatchObject({ status: 'REVERSED', reversalId: entries.rev!.id, total: '300.00' });
    expect(res.body.lines.map((l: { accountCode: string; debit: string; credit: string }) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['1320', '300.00', '0.00'],
      ['1310', '0.00', '300.00'],
    ]);
    expect((await get('acc', `/fin/journals/${entries.rev!.id}`)).body).toMatchObject({ reversalOf: entries.b!.id, entryDate: '2026-12-03' });
    expectError(await get('acc', '/fin/journals/999999'), 404, 'NOT_FOUND');
  });

  it('has no write routes: journals are posted only by engines/posting', async () => {
    for (const method of ['post', 'patch', 'put', 'delete'] as const) {
      const res = await request(app)[method](`/api/v1/fin/journals/${entries.a!.id}`).set('Authorization', `Bearer ${tokens.acc}`).send({});
      expect(res.status).toBe(404);
    }
    expect((await request(app).post('/api/v1/fin/journals').set('Authorization', `Bearer ${tokens.acc}`).send({})).status).toBe(404);
  });
});

describe('manual journal vouchers', () => {
  const post = (who: string, url: string, body = {}) => request(app).post(`/api/v1${url}`)
    .set('Authorization', `Bearer ${tokens[who]}`).set('Idempotency-Key', randomUUID()).send(body);
  const base = '/fin/manual-journals';
  const sign = (meaning: 'APPROVED' | 'REVERSED') => ({ signature: { meaning, password: TEST_PASSWORD, reason: 'Confirmed journal test' } });
  async function draft(debitCode = '5300', credit = '100.00') {
    const { rows } = await client.query<{ id: string; code: string }>(
      'SELECT id, code FROM fin.accounts WHERE code = ANY($1)', [[debitCode, '1110']],
    );
    const accounts = new Map(rows.map((row) => [row.code, row.id]));
    return { date: '2026-11-18', narration: 'Manual adjustment', lines: [
      { accountId: accounts.get(debitCode), debit: '100.00', credit: '0' },
      { accountId: accounts.get('1110'), debit: '0', credit },
    ] };
  }

  it('uses JV numbering and posts and reverses a separately approved journal with a signed mirror', async () => {
    const created = await post('acc', base, await draft());
    expect(created.status).toBe(201);
    expect(created.body.docNo).toMatch(/^JV-2627-\d{5}$/);
    const path = `${base}/${created.body.id}`;
    expectError(await post('acc', `${path}/post`), 409, 'INVALID_TRANSITION');
    const submitted = await post('acc', `${path}/submit`);
    expect(submitted.body.approvalStatus).toBe('PENDING');
    expect((await post('fm', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await post('acc', `${path}/post`)).body.status).toBe('POSTED');
    expectError(await post('acc', `${path}/reverse`, { ...sign('REVERSED'), date: '2026-12-02' }), 403, 'FORBIDDEN');
    const reverse = await post('fm', `${path}/reverse`, { ...sign('REVERSED'), date: '2026-12-02' });
    expect(reverse.body.status).toBe('REVERSED');
    const mirror = await get('fm', `/fin/journals/${reverse.body.reversalId}`);
    expect(mirror.body).toMatchObject({ reversalOf: created.body.id, lines: [
      { debit: '0.00', credit: '100.00' }, { debit: '100.00', credit: '0.00' },
    ] });
  });

  it('rejects unbalanced and control account vouchers', async () => {
    expectError(await post('acc', base, await draft('5300', '99.00')), 422, 'JOURNAL_UNBALANCED');
    for (const control of ['1210', '1310', '2110', '2120']) {
      expectError(await post('acc', base, await draft(control)), 422, 'CONTROL_ACCOUNT');
    }
  });

  it('rejects a closed period', async () => {
    const period = await client.query<{ id: string }>("SELECT id FROM core.fiscal_periods WHERE status = 'OPEN' ORDER BY start_date LIMIT 1");
    const id = period.rows[0]!.id;
    expect((await post('fm', `/core/fiscal-periods/${id}/close`, { reason: 'Month close' })).status).toBe(200);
    expectError(await post('acc', base, { ...await draft(), date: '2026-07-15' }), 422, 'PERIOD_CLOSED');
  });

  it('locks a submitted voucher: its lines and data cannot change in the database (RECORD_LOCKED)', async () => {
    const created = await post('acc', base, await draft());
    expect(created.status).toBe(201);
    expect((await post('acc', `${base}/${created.body.id}/submit`)).body.approvalStatus).toBe('PENDING');
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM fin.accounts WHERE code = '5300'`);
    const attempt = async (sqlText: string, params: unknown[]) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.user_id', '1', true), set_config('app.company_id', '1', true)`);
        await client.query(sqlText, params);
      } finally {
        await client.query('ROLLBACK');
      }
    };
    await expect(attempt(`INSERT INTO fin.journal_lines (entry_id, line_no, account_id, debit) VALUES ($1, 9, $2, 1)`,
      [created.body.id, rows[0]!.id])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(attempt(`UPDATE fin.journal_lines SET debit = 1 WHERE entry_id = $1 AND line_no = 1`, [created.body.id]))
      .rejects.toThrow(/RECORD_LOCKED/);
    await expect(attempt(`UPDATE fin.journal_entries SET narration = 'changed' WHERE id = $1`, [created.body.id]))
      .rejects.toThrow(/RECORD_LOCKED/);
  });

  describe('cancel (owner 03-12, 0071): DRAFT → CANCELLED by the creator or the Finance Manager, with a reason', () => {
    const cancel = (who: string, id: string, reason?: string) => post(who, `${base}/${id}/cancel`, reason === undefined ? {} : { reason });
    const dbAs = async (userId: string, sqlText: string, params: unknown[]) => {
      await client.query('BEGIN');
      try {
        await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
        await client.query(sqlText, params);
      } finally {
        await client.query('ROLLBACK');
      }
    };
    const userId = async (username: string) =>
      (await client.query<{ id: string }>('SELECT id FROM core.users WHERE username = $1', [username])).rows[0]!.id;

    it('the creator cancels a draft with a reason; it never submits or posts afterwards', async () => {
      const created = await post('acc', base, await draft());
      const id = created.body.id as string;
      expectError(await cancel('acc', id), 400, 'VALIDATION_FAILED'); // reason required
      expectError(await cancel('acc2', id, 'Not mine to cancel'), 403, 'FORBIDDEN'); // another accountant
      expectError(await cancel('ceo', id, 'No key'), 403, 'FORBIDDEN');
      const done = await cancel('acc', id, 'Duplicate of an earlier voucher');
      expect(done.status).toBe(200);
      expect(done.body.status).toBe('CANCELLED');
      const hist = await client.query<{ from_status: string; to_status: string; reason: string }>(
        `SELECT from_status, to_status, reason FROM core.status_history WHERE entity_table = 'fin.journal_entries' AND entity_id = $1 ORDER BY id`, [id],
      );
      expect(hist.rows.at(-1)).toEqual({ from_status: 'DRAFT', to_status: 'CANCELLED', reason: 'Duplicate of an earlier voucher' });
      expectError(await cancel('acc', id, 'Again'), 409, 'INVALID_TRANSITION');
      expectError(await post('acc', `${base}/${id}/submit`), 409, 'INVALID_TRANSITION');
      expectError(await post('acc', `${base}/${id}/post`), 409, 'INVALID_TRANSITION');
    });

    it('the Finance Manager cancels a submitted voucher: the waiting approval is withdrawn and cannot be approved', async () => {
      const created = await post('acc', base, await draft());
      const id = created.body.id as string;
      const submitted = await post('acc', `${base}/${id}/submit`);
      expect(submitted.body.approvalStatus).toBe('PENDING');
      const done = await cancel('fm', id, 'Posted by mistake to the wrong cost centre');
      expect(done.body).toMatchObject({ status: 'CANCELLED', approvalStatus: 'CANCELLED' });
      expect((await post('fm', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(409);
    });

    it('an approved but unposted voucher may be cancelled; a POSTED one is reversed, never cancelled', async () => {
      const created = await post('acc', base, await draft());
      const id = created.body.id as string;
      const submitted = await post('acc', `${base}/${id}/submit`);
      expect((await post('fm', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(200);
      expect((await post('acc', `${base}/${id}/post`)).body.status).toBe('POSTED');
      expectError(await cancel('fm', id, 'Too late'), 409, 'INVALID_TRANSITION');
      const other = await post('acc', base, await draft());
      const sub2 = await post('acc', `${base}/${other.body.id as string}/submit`);
      expect((await post('fm', `/core/approvals/${sub2.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(200);
      expect((await cancel('acc', other.body.id as string, 'No longer needed')).body.status).toBe('CANCELLED');
      expectError(await post('acc', `${base}/${other.body.id as string}/post`), 409, 'INVALID_TRANSITION');
      // System journals are never cancelled.
      expectError(await cancel('fm', entries.a!.id, 'System entry'), 404, 'NOT_FOUND');
    });

    it('the database refuses: another user without the Finance Manager key, a pending approval, system journals, and any change after', async () => {
      const created = await post('acc', base, await draft());
      const id = created.body.id as string;
      const acc2 = await userId('j_acc2');
      await expect(dbAs(acc2, `UPDATE fin.journal_entries SET status = 'CANCELLED' WHERE id = $1`, [id])).rejects.toThrow(/FORBIDDEN/);
      await post('acc', `${base}/${id}/submit`);
      const acc = await userId('j_acc');
      await expect(dbAs(acc, `UPDATE fin.journal_entries SET status = 'CANCELLED' WHERE id = $1`, [id])).rejects.toThrow(/withdraw the waiting approval/);
      await expect(dbAs('1', `UPDATE fin.journal_entries SET status = 'CANCELLED' WHERE id = $1`, [entries.a!.id])).rejects.toThrow(/INVALID_TRANSITION/);
      await cancel('acc', id, 'Withdrawn');
      for (const sqlText of [
        `UPDATE fin.journal_entries SET status = 'DRAFT' WHERE id = $1`,
        `UPDATE fin.journal_entries SET status = 'POSTED', posted_at = now(), posted_by = 1 WHERE id = $1`,
        `UPDATE fin.journal_entries SET narration = 'changed' WHERE id = $1`,
      ]) {
        await expect(dbAs('1', sqlText, [id])).rejects.toThrow(/RECORD_LOCKED/);
      }
      await expect(dbAs('1', 'UPDATE fin.journal_lines SET debit = 1 WHERE entry_id = $1 AND line_no = 1', [id])).rejects.toThrow(/POSTED_IMMUTABLE|RECORD_LOCKED/);
      await expect(dbAs('1', `INSERT INTO core.approvals (doc_type, doc_table, doc_id, doc_no, status, requested_by)
        SELECT 'JOURNAL', 'fin.journal_entries', id::text, doc_no, 'PENDING', 1 FROM fin.journal_entries WHERE id = $1`, [id])).rejects.toThrow(/cancelled journal voucher/);
    });

    it('a cancelled voucher does not block period close; a draft does', async () => {
      const open = await client.query<{ id: string }>("SELECT id FROM core.fiscal_periods WHERE status = 'OPEN' ORDER BY start_date LIMIT 1");
      const periodId = open.rows[0]!.id;
      const { rows: [period] } = await client.query<{ start_date: string }>(`SELECT to_char(start_date, 'YYYY-MM-DD') AS start_date FROM core.fiscal_periods WHERE id = $1`, [periodId]);
      const created = await post('acc', base, { ...await draft(), date: period!.start_date });
      expect(created.status).toBe(201);
      expectError(await post('fm', `/core/fiscal-periods/${periodId}/close`, { reason: 'Month close' }), 422, 'PERIOD_HAS_UNPOSTED');
      expect((await cancel('acc', created.body.id as string, 'Not needed this month')).body.status).toBe('CANCELLED');
      expect((await post('fm', `/core/fiscal-periods/${periodId}/close`, { reason: 'Month close' })).status).toBe(200);
    });
  });

  it('refuses approval by the creator even when they hold the Finance Manager role', async () => {
    const created = await post('dual', base, await draft());
    const submitted = await post('dual', `${base}/${created.body.id}/submit`);
    expect(submitted.body.approvalStatus).toBe('PENDING');
    expectError(await post('dual', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED')), 403, 'SEGREGATION_OF_DUTIES');
  });
});
