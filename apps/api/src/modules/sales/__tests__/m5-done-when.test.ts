// M5 close-out (task 6): the build-plan Done-when, end to end.
//   "An over-limit order waits on ON_CREDIT_HOLD until the Finance Manager approves."
// The chain: an approved price list → a quotation approved, sent and accepted → orders priced from the list and from
// the accepted quotation → the credit check (open AR from the GL + unbilled confirmed orders + this order) puts the
// over-limit order ON_CREDIT_HOLD with an SO_CREDIT approval → while it waits nobody else moves it (API and DB) →
// the Finance Manager sees the exposure and releases it with an e-signature → CONFIRMED, with a RELEASE credit check.
// Every rule in the chain has its own tests (orders / quotations / quotation-costing / quality-agreement, masters).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'patch', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const patch = (who: string, url: string, body: unknown) => call('patch', who, url, body);
const sig = (meaning: 'APPROVED' | 'REJECTED', reason = 'Customer pays on time') => ({ password: TEST_PASSWORD, meaning, reason });
const approve = (approvalId: string, who: string) => post(who, `/core/approvals/${approvalId}/approve`, { signature: sig('APPROVED') });

function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: (res.body as { error?: { code?: string } }).error?.code }).toEqual({ status, code });
}
function expectOk(res: request.Response, status = 200): void {
  expect({ status: res.status, error: (res.body as { error?: unknown }).error }).toEqual({ status, error: undefined });
}

async function inTx<T>(userId: string, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    const out = await work();
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
const one = async (text: string, values: unknown[] = []) => (await client.query<{ id: string }>(text, values)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor = '1') =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [
    table,
    id,
    from,
    to,
    actor,
  ]);
async function statusHistory(id: string): Promise<string[]> {
  const { rows } = await client.query<{ f: string | null; t: string }>(
    `SELECT from_status AS f, to_status AS t FROM core.status_history WHERE entity_table = 'sales.sales_orders' AND entity_id = $1 ORDER BY id`,
    [id],
  );
  return rows.map((r) => `${r.f ?? '-'}>${r.t}`);
}

function periodOf(date: string) {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const fyStart = m >= 7 ? y : y - 1;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const name = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return { fy: `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, no: ((m + 5) % 12) + 1, name: `${name}-${y}`, start: `${date.slice(0, 7)}-01`, end };
}

/** A POSTED sales-invoice journal (Dr AR / Cr revenue) as SYSTEM: stands in for the M8 invoice. Open AR reads the GL. */
async function postInvoiceJournal(customerId: string, amount: string): Promise<void> {
  await inTx('1', async () => {
    const acct = async (role: string) =>
      one(`SELECT account_id AS id FROM fin.posting_rules WHERE event = 'SALES_INVOICE' AND account_role = $1 AND item_category_id IS NULL`, [role]);
    const entry = await one(
      `INSERT INTO fin.journal_entries (doc_no, entry_date, period_id, source_type, source_id, event, narration, status)
       VALUES ('SJ-M5DW-1', $1, $2, 'SALES_INVOICE', 1, 'SALES_INVOICE', 'Earlier invoice, unpaid', 'DRAFT') RETURNING id`,
      [TODAY, ids.period],
    );
    await history('fin.journal_entries', entry, null, 'DRAFT');
    await client.query(`INSERT INTO fin.journal_lines (entry_id, line_no, account_id, debit, customer_id) VALUES ($1, 1, $2, $3, $4)`, [
      entry,
      await acct('ACCOUNTS_RECEIVABLE'),
      amount,
      customerId,
    ]);
    await client.query(`INSERT INTO fin.journal_lines (entry_id, line_no, account_id, credit) VALUES ($1, 2, $2, $3)`, [entry, await acct('SALES_REVENUE'), amount]);
    await history('fin.journal_entries', entry, 'DRAFT', 'POSTED');
    await client.query(`UPDATE fin.journal_entries SET status = 'POSTED', posted_at = now(), posted_by = 1 WHERE id = $1`, [entry]);
  });
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['se', ['SALES_EXECUTIVE']],
    ['sm', ['SALES_MANAGER']],
    ['sm2', ['SALES_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['ceo', ['CEO']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `m5dw_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `m5dw_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }

  // CITY: an ACTIVE customer with a credit limit of PKR 100,000. One ACTIVE FG item (tablets) with a product.
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.cat = await one(`INSERT INTO master.item_categories (code, name) VALUES ('FG', 'Finished goods') RETURNING id`);
    ids.cust = await one(`INSERT INTO master.customers (code, name, ntn, status, credit_limit) VALUES ('CITY', 'City Pharmacy', '1234567', 'ACTIVE', 100000) RETURNING id`);
    await history('master.customers', ids.cust!, null, 'ACTIVE');
  });
  await inTx(userIds.wm!, async () => {
    ids.fg = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ('FG-PARA', 'Paracetamol 500', 'FG', $1, $2, 'DRAFT') RETURNING id`, [
      ids.cat,
      ids.tab,
    ]);
    await history('master.items', ids.fg!, null, 'DRAFT', userIds.wm);
  });
  await inTx(userIds.qam!, async () => {
    await history('master.items', ids.fg!, 'DRAFT', 'ACTIVE', userIds.qam);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [ids.fg]);
  });
  await inTx('1', () => client.query(`INSERT INTO master.products (item_id) VALUES ($1)`, [ids.fg]));
  const p = periodOf(TODAY);
  await inTx(userIds.fm!, async () => {
    ids.period = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [p.fy, p.no, p.name, p.start, p.end],
    );
    await history('core.fiscal_periods', ids.period!, null, 'OPEN', userIds.fm);
  });
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('M5 Done when: an over-limit order waits on ON_CREDIT_HOLD until the Finance Manager approves', () => {
  it('price list → accepted quotation → orders → credit hold → Finance Manager release', async () => {
    // 1. A general PKR trade price of 10.00 per tablet, ACTIVE only after a second Sales Manager approves it.
    const pl = await post('sm', '/master/price-lists', { code: 'TP', name: 'Trade price', currency: 'PKR', validFrom: TODAY });
    expectOk(pl, 201);
    expectOk(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId: ids.fg, uomId: ids.tab, unitPrice: '10' }), 201);
    const plSub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
    expectOk(plSub);
    expectOk(await approve(plSub.body.approvalId, 'sm2'));

    // 2. A quotation for 8,000 tablets at 9.70 (3% off the list): approved, sent, accepted.
    const sheet = { rmCost: '4000', pmCost: '1500', conversionCost: '1200', overheadCost: '800', margin: '1500' };
    const q = await post('se', '/sales/quotations', {
      customerId: ids.cust,
      validUntil: addDays(TODAY, 30),
      lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '8000', unitPrice: '9.70', costSheet: sheet }],
    });
    expectOk(q, 201);
    const qSub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(qSub);
    expectOk(await approve(qSub.body.approvalId, 'sm'));
    expectOk(await post('se', `/sales/quotations/${q.body.id}/send`));
    expectOk(await post('se', `/sales/quotations/${q.body.id}/accept`));
    const quoteLine = (await get('se', `/sales/quotations/${q.body.id}`)).body.lines[0].id as string;

    // 3. CITY already owes 30,000 (a posted invoice in the GL), and a first order of 2,000 × 10 = 20,000 is confirmed
    //    within the limit (30,000 + 0 + 20,000 = 50,000).
    await postInvoiceJournal(ids.cust!, '30000.00');
    const first = await post('se', '/sales/orders', { customerId: ids.cust, lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '2000' }] });
    expectOk(first, 201);
    const firstOk = await post('se', `/sales/orders/${first.body.id}/confirm`);
    expectOk(firstOk);
    expect(firstOk.body).toMatchObject({
      status: 'CONFIRMED',
      creditCheck: { openAr: '30000.00', unbilledOrders: '0.00', orderAmount: '20000.00', exposure: '50000.00', excess: '0.00', result: 'PASS' },
    });

    // 4. The order from the accepted quotation: 8,000 × 9.70 = 77,600. 30,000 + 20,000 + 77,600 = 127,600 > 100,000.
    const o = await post('se', '/sales/orders', {
      customerId: ids.cust,
      quotationId: q.body.id,
      lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '8000', quotationLineId: quoteLine }],
    });
    expectOk(o, 201);
    expect(o.body).toMatchObject({ totalAmount: '77600.00', lines: [{ unitPrice: '9.700000', priceSource: 'QUOTATION' }] });
    const held = await post('se', `/sales/orders/${o.body.id}/confirm`);
    expectOk(held);
    expect(held.body).toMatchObject({
      status: 'ON_CREDIT_HOLD',
      creditCheck: { kind: 'CONFIRM', openAr: '30000.00', unbilledOrders: '20000.00', orderAmount: '77600.00', exposure: '127600.00', excess: '27600.00', result: 'HOLD' },
    });
    const approvalId = held.body.approvalId as string;
    const approval = (await get('fm', `/core/approvals/${approvalId}`)).body;
    expect(approval).toMatchObject({ docType: 'SO_CREDIT', docTable: 'sales.sales_orders', measuredValue: '27600.00' });
    expect(approval.steps.map((s: Body) => [s.stepNo, s.roleCode, s.status])).toEqual([[1, 'FINANCE_MANAGER', 'PENDING']]);

    // 5. It waits. It is in the Finance Manager's credit-hold queue; nobody else moves it.
    expect((await get('fm', '/sales/orders?status=ON_CREDIT_HOLD')).body.items.map((x: Body) => x.id)).toEqual([o.body.id]);
    expectError(await patch('se', `/sales/orders/${o.body.id}`, { customerId: ids.cust, lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '1' }] }), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/orders/${o.body.id}/confirm`), 409, 'RECORD_LOCKED');
    expectError(await approve(approvalId, 'se'), 403, 'SEGREGATION_OF_DUTIES'); // the creator
    expectError(await approve(approvalId, 'sm'), 403, 'FORBIDDEN');
    expectError(await approve(approvalId, 'ceo'), 403, 'FORBIDDEN');
    //    Nor the database: a raw status change, even with history, is refused without a release check.
    await expect(
      inTx(userIds.fm!, async () => {
        await history('sales.sales_orders', o.body.id as string, 'ON_CREDIT_HOLD', 'CONFIRMED', userIds.fm);
        await client.query(`UPDATE sales.sales_orders SET status = 'CONFIRMED' WHERE id = $1`, [o.body.id]);
      }),
    ).rejects.toThrow(/CREDIT_CHECK_REQUIRED/);
    expect((await get('se', `/sales/orders/${o.body.id}`)).body.status).toBe('ON_CREDIT_HOLD');
    //    Unbilled orders count only CONFIRMED ones: the held 77,600 does not raise anyone else's exposure yet.
    const exposure = await get('fm', `/sales/orders/${o.body.id}/credit-exposure`);
    expectOk(exposure);
    expect(exposure.body).toMatchObject({
      creditLimit: '100000.00',
      openAr: '30000.00',
      unbilledOrders: '20000.00',
      orderAmount: '77600.00',
      exposure: '127600.00',
      excess: '27600.00',
      otherHeld: [],
      exposureAllReleased: '127600.00',
    });

    // 6. The Finance Manager releases it (e-signature): CONFIRMED, with a RELEASE credit check signed by them.
    expectOk(await approve(approvalId, 'fm'));
    const released = (await get('se', `/sales/orders/${o.body.id}`)).body;
    expect(released).toMatchObject({
      status: 'CONFIRMED',
      creditCheck: { kind: 'RELEASE', checkedOn: TODAY, checkedBy: userIds.fm, exposure: '127600.00', excess: '27600.00', otherHeldAmount: '0.00' },
    });
    expect((await get('fm', `/core/approvals/${approvalId}`)).body).toMatchObject({ status: 'APPROVED' });
    expect(await statusHistory(o.body.id)).toEqual(['->DRAFT', 'DRAFT>ON_CREDIT_HOLD', 'ON_CREDIT_HOLD>CONFIRMED']);
    const { rows: checks } = await client.query<{ kind: string; result: string }>(
      `SELECT kind, result FROM sales.credit_checks WHERE order_id = $1 ORDER BY id`,
      [o.body.id],
    );
    expect(checks).toEqual([{ kind: 'CONFIRM', result: 'HOLD' }, { kind: 'RELEASE', result: 'HOLD' }]);
    expect((await get('fm', '/sales/orders?status=ON_CREDIT_HOLD')).body.items).toEqual([]);
    //    Audited by the DB trigger, and the released order is locked like any confirmed one.
    const { rows: audit } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM core.audit_log WHERE table_name = 'sales.sales_orders' AND record_id = $1 AND action = 'UPDATE'`,
      [o.body.id],
    );
    expect(audit[0]!.n).toBeGreaterThan(0);
    expectError(await patch('se', `/sales/orders/${o.body.id}`, { customerId: ids.cust, lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '1' }] }), 409, 'RECORD_LOCKED');
  });
});
