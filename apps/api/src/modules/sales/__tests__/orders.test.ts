// Sales orders (M5 task 4; 0049): prices from an ACCEPTED quotation or the price list, credit check on confirm
// (open AR + unbilled confirmed orders + this order vs the credit limit), ON_CREDIT_HOLD until the Finance Manager
// approves (SO_CREDIT), cancel while nothing is dispatched. Happy paths and every refusal; DB backstops with raw SQL.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { creditFigures } from '../orders.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
const day = (n: number) => addDays(TODAY, n);
let journalSeq = 0;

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

/**
 * A POSTED sales-invoice journal (Dr AR customer / Cr revenue) as SYSTEM: stands in for the M8 invoice, whose
 * module does not exist yet. The credit check reads open AR from the GL.
 */
async function postInvoiceJournal(customerId: string, amount: string): Promise<void> {
  await inTx('1', async () => {
    const acct = async (role: string) =>
      one(`SELECT account_id AS id FROM fin.posting_rules WHERE event = 'SALES_INVOICE' AND account_role = $1 AND item_category_id IS NULL`, [role]);
    const entry = await one(
      `INSERT INTO fin.journal_entries (doc_no, entry_date, period_id, source_type, source_id, event, narration, status)
       VALUES ($1, $2, $3, 'SALES_INVOICE', $4, 'SALES_INVOICE', 'Test invoice', 'DRAFT') RETURNING id`,
      [`SJ-TEST-${++journalSeq}`, TODAY, ids.period, journalSeq],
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

const line = (over: Body = {}) => ({ itemId: ids.fg, uomId: ids.tab, qty: '5000', ...over });
const order = (over: Body = {}) => ({ customerId: ids.cust, lines: [line()], ...over });
async function confirmed(body: Body, who = 'se'): Promise<Body> {
  const o = await post(who, '/sales/orders', body);
  expectOk(o, 201);
  const c = await post(who, `/sales/orders/${o.body.id}/confirm`);
  expectOk(c);
  return c.body as Body;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['se', ['SALES_EXECUTIVE']],
    ['se2', ['SALES_EXECUTIVE']],
    ['sm', ['SALES_MANAGER']],
    ['sm2', ['SALES_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['sefm', ['SALES_EXECUTIVE', 'FINANCE_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qam', ['QA_MANAGER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `so_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `so_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }

  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.cat = await one(`INSERT INTO master.item_categories (code, name) VALUES ('FG', 'Finished goods') RETURNING id`);
    for (const [key, code, status, limit] of [
      ['cust', 'CITY', 'ACTIVE', '100000'],
      ['cust2', 'METRO', 'ACTIVE', '50000'],
      ['cust3', 'TOWN', 'ACTIVE', '1000000'],
      ['export', 'GULF', 'ACTIVE', '1000000'],
      ['holdCust', 'HOLDCO', 'ACTIVE', '100000'],
      ['draftCust', 'NEWCO', 'DRAFT', '1000000'],
    ] as const) {
      ids[key] = await one(`INSERT INTO master.customers (code, name, ntn, status, credit_limit) VALUES ($1, $1, '1234567', $2, $3) RETURNING id`, [code, status, limit]);
      await history('master.customers', ids[key]!, null, status);
    }
  });
  for (const [key, code] of [['fg', 'FG-PARA'], ['fgNoPrice', 'FG-NOPRICE']] as const) {
    await inTx(userIds.wm!, async () => {
      ids[key] = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, 'FG', $2, $3, 'DRAFT') RETURNING id`, [
        code,
        ids.cat,
        ids.tab,
      ]);
      await history('master.items', ids[key]!, null, 'DRAFT', userIds.wm);
    });
    await inTx(userIds.qam!, async () => {
      await history('master.items', ids[key]!, 'DRAFT', 'ACTIVE', userIds.qam);
      await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [ids[key]]);
    });
  }
  await inTx('1', async () => {
    await client.query(`INSERT INTO master.products (item_id) VALUES ($1), ($2)`, [ids.fg, ids.fgNoPrice]);
  });
  const p = periodOf(TODAY);
  await inTx(userIds.fm!, async () => {
    ids.period = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [p.fy, p.no, p.name, p.start, p.end],
    );
    await history('core.fiscal_periods', ids.period!, null, 'OPEN', userIds.fm);
  });

  // General trade prices from today: PKR 10.00 and USD 0.05 per tablet (approved by a second Sales Manager).
  for (const [code, currency, price] of [['TP', 'PKR', '10'], ['EXP', 'USD', '0.05']] as const) {
    const pl = await post('sm', '/master/price-lists', { code, name: code, currency, validFrom: TODAY });
    expectOk(pl, 201);
    expectOk(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId: ids.fg, uomId: ids.tab, unitPrice: price }), 201);
    const sub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
    expectOk(sub);
    expectOk(await approve(sub.body.approvalId, 'sm2'));
  }

  // An ACCEPTED quotation for CITY at 9.70 per tablet.
  const sheet = { rmCost: '4000', pmCost: '1500', conversionCost: '1200', overheadCost: '800', margin: '1500' };
  const q = await post('se', '/sales/quotations', { customerId: ids.cust, validUntil: day(9), lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '10000', unitPrice: '9.70', costSheet: sheet }] });
  expectOk(q, 201);
  const qs = await post('se', `/sales/quotations/${q.body.id}/submit`);
  expectOk(await approve(qs.body.approvalId, 'sm'));
  expectOk(await post('se', `/sales/quotations/${q.body.id}/send`));
  expectOk(await post('se', `/sales/quotations/${q.body.id}/accept`));
  ids.quote = q.body.id;
  // Lines are re-written on submit: take the ids of the accepted version.
  ids.quoteLine = (await get('se', `/sales/quotations/${q.body.id}`)).body.lines[0].id;
  // An APPROVED (not accepted) quotation.
  const q2 = await post('se', '/sales/quotations', { customerId: ids.cust, validUntil: day(9), lines: [{ itemId: ids.fg, uomId: ids.tab, qty: '1', unitPrice: '9.80', costSheet: sheet }] });
  expectOk(await approve((await post('se', `/sales/quotations/${q2.body.id}/submit`)).body.approvalId, 'sm'));
  ids.quoteApproved = q2.body.id;
  ids.quoteApprovedLine = (await get('se', `/sales/quotations/${q2.body.id}`)).body.lines[0].id;
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('credit arithmetic', () => {
  it('exposure = open AR + unbilled orders + this order; within the limit (≤) passes', () => {
    expect(creditFigures({ creditLimit: '100000', openAr: '20000', unbilledOrders: '30000', orderAmount: '50000' })).toEqual({
      creditLimit: '100000.00',
      openAr: '20000.00',
      unbilledOrders: '30000.00',
      orderAmount: '50000.00',
      exposure: '100000.00',
      excess: '0.00',
      result: 'PASS',
    });
    expect(creditFigures({ creditLimit: '100000', openAr: '20000', unbilledOrders: '30000', orderAmount: '50000.01' })).toMatchObject({ excess: '0.01', result: 'HOLD' });
    // A credit balance (customer paid in advance) lowers the exposure.
    expect(creditFigures({ creditLimit: '0', openAr: '-500', unbilledOrders: '0', orderAmount: '500' })).toMatchObject({ exposure: '0.00', result: 'PASS' });
  });
});

describe('drafting orders: the price comes from the accepted quotation or the price list', () => {
  it('prices a line from the price list on the order date', async () => {
    const res = await post('se', '/sales/orders', order({ customerPoRef: 'PO-778', requestedDeliveryDate: day(5), notes: 'Urgent' }));
    expectOk(res, 201);
    expect(res.body).toMatchObject({ customerCode: 'CITY', orderDate: TODAY, currency: 'PKR', totalAmount: '50000.00', status: 'DRAFT', creditCheck: null });
    expect(res.body.docNo).toMatch(/^SO-\d{4}-00001$/);
    expect(res.body.lines[0]).toMatchObject({ unitPrice: '10.000000', priceSource: 'PRICE_LIST', priceListCode: 'TP', lineAmount: '50000.00', dispatchedQty: '0.0000' });
    expect(await statusHistory(res.body.id)).toEqual(['->DRAFT']);
    ids.o1 = res.body.id;
  });

  it('prices a line from an ACCEPTED quotation (its currency, its price)', async () => {
    const res = await post('se', '/sales/orders', order({ quotationId: ids.quote, lines: [line({ quotationLineId: ids.quoteLine, qty: '2000' })] }));
    expectOk(res, 201);
    expect(res.body).toMatchObject({ quotationId: ids.quote, totalAmount: '19400.00' });
    expect(res.body.quotationDocNo).toMatch(/^QT-/);
    expect(res.body.lines[0]).toMatchObject({ unitPrice: '9.700000', priceSource: 'QUOTATION', quotationLineId: ids.quoteLine, priceListId: null });
  });

  it('refuses what cannot be ordered', async () => {
    expectError(await post('sm', '/sales/orders', order()), 403, 'FORBIDDEN');
    expectError(await post('fm', '/sales/orders', order()), 403, 'FORBIDDEN');
    expectError(await post('se', '/sales/orders', order({ lines: [] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/orders', order({ lines: [line({ unitPrice: '1' })] })), 400, 'VALIDATION_FAILED'); // prices are never typed
    expectError(await post('se', '/sales/orders', order({ lines: [line({ itemId: ids.fgNoPrice })] })), 404, 'PRICE_NOT_FOUND');
    expectError(await post('se', '/sales/orders', order({ lines: [line({ uomId: ids.kg })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/orders', order({ lines: [line({ quotationLineId: ids.quoteLine })] })), 400, 'VALIDATION_FAILED'); // no quotation
    expectError(await post('se', '/sales/orders', order({ customerId: ids.draftCust })), 422, 'CUSTOMER_NOT_ACTIVE');
    expectError(await post('se', '/sales/orders', order({ requestedDeliveryDate: day(-1) })), 400, 'VALIDATION_FAILED');
    // The quotation: ACCEPTED, this customer's, the right line, its currency.
    expectError(
      await post('se', '/sales/orders', order({ customerId: ids.cust2, quotationId: ids.quote, lines: [line({ quotationLineId: ids.quoteLine })] })),
      422,
      'QUOTATION_NOT_ORDERABLE',
    );
    expectError(
      await post('se', '/sales/orders', order({ quotationId: ids.quoteApproved, lines: [line({ quotationLineId: ids.quoteApprovedLine })] })),
      422,
      'QUOTATION_NOT_ORDERABLE',
    );
    expectError(await post('se', '/sales/orders', order({ quotationId: ids.quote, lines: [line()] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/orders', order({ quotationId: ids.quote, currency: 'USD', lines: [line({ quotationLineId: ids.quoteLine })] })), 400, 'VALIDATION_FAILED');
    expectError(await get('wm', '/sales/orders'), 403, 'FORBIDDEN');
  });
});

describe('confirm runs the credit check (open AR + unbilled confirmed orders + this order vs the limit)', () => {
  it('within the limit: CONFIRMED, with the check kept', async () => {
    const res = await post('se', `/sales/orders/${ids.o1}/confirm`);
    expectOk(res);
    expect(res.body).toMatchObject({ status: 'CONFIRMED', confirmedBy: userIds.se, exchangeRate: '1.000000', rateDate: TODAY, approvalId: null });
    expect(res.body.creditCheck).toMatchObject({
      checkedOn: TODAY,
      creditLimit: '100000.00',
      openAr: '0.00',
      unbilledOrders: '0.00',
      orderAmount: '50000.00',
      exposure: '50000.00',
      excess: '0.00',
      result: 'PASS',
    });
    expect(await statusHistory(ids.o1!)).toEqual(['->DRAFT', 'DRAFT>CONFIRMED']);
    expectError(await patch('se', `/sales/orders/${ids.o1}`, order()), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/orders/${ids.o1}/confirm`), 409, 'RECORD_LOCKED');
  });

  it('Done when: an over-limit order waits on ON_CREDIT_HOLD until the Finance Manager approves', async () => {
    // 50,000 already confirmed and not invoiced + 60,000 = 110,000 > 100,000.
    const o = await post('se', '/sales/orders', order({ lines: [line({ qty: '6000' })] }));
    const res = await post('se', `/sales/orders/${o.body.id}/confirm`);
    expectOk(res);
    expect(res.body).toMatchObject({ status: 'ON_CREDIT_HOLD' });
    expect(res.body.creditCheck).toMatchObject({ unbilledOrders: '50000.00', orderAmount: '60000.00', exposure: '110000.00', excess: '10000.00', result: 'HOLD' });
    const approval = (await get('fm', `/core/approvals/${res.body.approvalId}`)).body;
    expect(approval).toMatchObject({ docType: 'SO_CREDIT', docTable: 'sales.sales_orders', measure: 'AMOUNT_PKR', measuredValue: '10000.00' });
    expect(approval.steps.map((s: Body) => [s.stepNo, s.roleCode])).toEqual([[1, 'FINANCE_MANAGER']]);
    // The hold queue shows it.
    const queue = await get('fm', '/sales/orders?status=ON_CREDIT_HOLD');
    expect(queue.body.items.map((x: Body) => x.id)).toEqual([o.body.id]);

    // Waiting: nothing changes; only the Finance Manager releases it.
    expectError(await patch('se', `/sales/orders/${o.body.id}`, order()), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/orders/${o.body.id}/confirm`), 409, 'RECORD_LOCKED');
    expectError(await approve(res.body.approvalId, 'se'), 403, 'SEGREGATION_OF_DUTIES');
    expectError(await approve(res.body.approvalId, 'sm'), 403, 'FORBIDDEN');
    expect((await get('se', `/sales/orders/${o.body.id}`)).body.status).toBe('ON_CREDIT_HOLD');

    expectOk(await approve(res.body.approvalId, 'fm'));
    expect((await get('se', `/sales/orders/${o.body.id}`)).body.status).toBe('CONFIRMED');
    expect(await statusHistory(o.body.id)).toEqual(['->DRAFT', 'DRAFT>ON_CREDIT_HOLD', 'ON_CREDIT_HOLD>CONFIRMED']);
  });

  it('counts open AR from the GL; a rejected hold returns to DRAFT; at the limit exactly passes', async () => {
    await postInvoiceJournal(ids.cust2!, '30000.00');
    const o = await post('se', '/sales/orders', order({ customerId: ids.cust2, lines: [line({ qty: '3000' })] }));
    const held = await post('se', `/sales/orders/${o.body.id}/confirm`);
    expect(held.body).toMatchObject({ status: 'ON_CREDIT_HOLD' });
    expect(held.body.creditCheck).toMatchObject({ openAr: '30000.00', orderAmount: '30000.00', exposure: '60000.00', excess: '10000.00' });
    expectOk(await post('fm', `/core/approvals/${held.body.approvalId}/reject`, { signature: sig('REJECTED', 'Collect the open invoice first') }));
    expect((await get('se', `/sales/orders/${o.body.id}`)).body.status).toBe('DRAFT');
    // Reduced to 20,000: 30,000 + 20,000 = 50,000 = the limit.
    expectOk(await patch('se', `/sales/orders/${o.body.id}`, order({ customerId: ids.cust2, lines: [line({ qty: '2000' })] })));
    const ok = await post('se', `/sales/orders/${o.body.id}/confirm`);
    expect(ok.body).toMatchObject({ status: 'CONFIRMED', creditCheck: { exposure: '50000.00', result: 'PASS' } });
    expect(await statusHistory(o.body.id)).toEqual(['->DRAFT', 'DRAFT>ON_CREDIT_HOLD', 'ON_CREDIT_HOLD>DRAFT', 'DRAFT>CONFIRMED']);
  });

  it('whoever created or confirmed the order cannot release its hold', async () => {
    const o = await post('sefm', '/sales/orders', order({ customerId: ids.cust2, lines: [line({ qty: '100' })] }));
    const held = await post('se2', `/sales/orders/${o.body.id}/confirm`);
    expect(held.body.status).toBe('ON_CREDIT_HOLD');
    expectError(await approve(held.body.approvalId, 'sefm'), 403, 'SEGREGATION_OF_DUTIES'); // the creator
    expectOk(await approve(held.body.approvalId, 'fm'));
  });

  it('an export order is checked in PKR at the Finance rate of the order date', async () => {
    const o = await post('se', '/sales/orders', order({ customerId: ids.export, currency: 'USD', lines: [line({ qty: '100000' })] }));
    expect(o.body).toMatchObject({ currency: 'USD', totalAmount: '5000.00' });
    expectError(await post('se', `/sales/orders/${o.body.id}/confirm`), 422, 'RATE_MISSING');
    expect((await get('se', `/sales/orders/${o.body.id}`)).body).toMatchObject({ status: 'DRAFT', creditCheck: null });
    expectOk(await post('fm', '/fin/exchange-rates', { currency: 'USD', rateDate: TODAY, rate: '280.5', source: 'SBP' }));
    const ok = await post('se', `/sales/orders/${o.body.id}/confirm`);
    // 5,000 USD × 280.5 = 1,402,500 PKR against a 1,000,000 limit.
    expect(ok.body).toMatchObject({ status: 'ON_CREDIT_HOLD', exchangeRate: '280.500000', rateDate: TODAY, creditCheck: { orderAmount: '1402500.00', excess: '402500.00' } });
  });
});

describe('credit-hold release shows the customer’s other held orders (owner 2026-11-30, 0050)', () => {
  it('shows the exposure if all held orders were released, and the release keeps that figure in its credit check', async () => {
    // HOLDCO, limit 100,000: 60,000 confirmed; then 50,000 and 45,000 both wait on credit hold.
    const base = await confirmed(order({ customerId: ids.holdCust, lines: [line({ qty: '6000' })] }));
    expect(base.status).toBe('CONFIRMED');
    const a = await confirmed(order({ customerId: ids.holdCust, lines: [line({ qty: '5000' })] }));
    expect(a).toMatchObject({ status: 'ON_CREDIT_HOLD', creditCheck: { kind: 'CONFIRM', exposure: '110000.00', otherHeldAmount: '0.00', exposureAllReleased: '110000.00' } });
    const b = await confirmed(order({ customerId: ids.holdCust, lines: [line({ qty: '4500' })] }));
    expect(b).toMatchObject({ status: 'ON_CREDIT_HOLD', creditCheck: { kind: 'CONFIRM', exposure: '105000.00', otherHeldAmount: '50000.00', exposureAllReleased: '155000.00' } });

    // The release screen of A: its own figures, B waiting too, and 155,000 if both were released.
    const screen = await get('fm', `/sales/orders/${a.id}/credit-exposure`);
    expectOk(screen);
    expect(screen.body).toEqual({
      orderId: a.id,
      asOf: TODAY,
      creditLimit: '100000.00',
      openAr: '0.00',
      unbilledOrders: '60000.00',
      orderAmount: '50000.00',
      exposure: '110000.00',
      excess: '10000.00',
      otherHeld: [{ id: b.id, docNo: b.docNo, orderDate: TODAY, currency: 'PKR', totalAmount: '45000.00', amountPkr: '45000.00' }],
      otherHeldAmount: '45000.00',
      exposureAllReleased: '155000.00',
      excessAllReleased: '55000.00',
    });
    // Only for an order on credit hold.
    expectError(await get('fm', `/sales/orders/${base.id}/credit-exposure`), 409, 'INVALID_TRANSITION');
    expectError(await get('fm', '/sales/orders/999999/credit-exposure'), 404, 'NOT_FOUND');

    // Released by the Finance Manager: a RELEASE check with today's figures and the all-released exposure.
    expectOk(await approve(a.approvalId as string, 'fm'));
    const released = (await get('se', `/sales/orders/${a.id}`)).body;
    expect(released).toMatchObject({ status: 'CONFIRMED' });
    expect(released.creditCheck).toMatchObject({
      kind: 'RELEASE',
      checkedOn: TODAY,
      checkedBy: userIds.fm,
      unbilledOrders: '60000.00',
      orderAmount: '50000.00',
      exposure: '110000.00',
      excess: '10000.00',
      result: 'HOLD',
      otherHeldAmount: '45000.00',
      exposureAllReleased: '155000.00',
    });
    const { rows } = await client.query<{ kind: string; n: number }>(
      `SELECT kind, count(*)::int AS n FROM sales.credit_checks WHERE order_id = $1 GROUP BY kind ORDER BY kind`,
      [a.id],
    );
    expect(rows).toEqual([{ kind: 'CONFIRM', n: 1 }, { kind: 'RELEASE', n: 1 }]);
    const { rows: why } = await client.query<{ reason: string }>(
      `SELECT reason FROM core.status_history WHERE entity_table = 'sales.sales_orders' AND entity_id = $1 AND to_status = 'CONFIRMED'`,
      [a.id],
    );
    expect(why[0]!.reason).toMatch(/exposure 110000\.00; 155000\.00 if all 2 held orders were released/);

    // B now: A counts as unbilled, nothing else is held.
    expect((await get('fm', `/sales/orders/${b.id}/credit-exposure`)).body).toMatchObject({
      unbilledOrders: '110000.00',
      exposure: '155000.00',
      otherHeld: [],
      otherHeldAmount: '0.00',
      exposureAllReleased: '155000.00',
      excessAllReleased: '55000.00',
    });
  });

  it('the database releases a hold only with a matching RELEASE check, then only through the approval', async () => {
    const held = await confirmed(order({ customerId: ids.holdCust, lines: [line({ qty: '100' })] }));
    expect(held.status).toBe('ON_CREDIT_HOLD');
    const release = `UPDATE sales.sales_orders SET status = 'CONFIRMED' WHERE id = $1`;
    const releaseCheck = (exposure: string, otherHeld: string | null, all: string | null) =>
      client.query(
        `INSERT INTO sales.credit_checks (order_id, checked_on, credit_limit, open_ar, unbilled_orders, order_amount, exposure, excess, result,
                                          kind, other_held_amount, exposure_all_released)
         VALUES ($1, $2, 100000, 0, $3::numeric - 1000, 1000, $3, $3::numeric - 100000, 'HOLD', 'RELEASE', $4, $5)`,
        [held.id, TODAY, exposure, otherHeld, all],
      );
    const attempt = (work: () => Promise<unknown>) =>
      inTx(userIds.fm!, async () => {
        await work();
        await history('sales.sales_orders', held.id as string, 'ON_CREDIT_HOLD', 'CONFIRMED', userIds.fm);
        await client.query(release, [held.id]);
      });
    // No release check (only the confirm check).
    await expect(attempt(async () => undefined)).rejects.toThrow(/CREDIT_CHECK_REQUIRED/);
    // A release check must carry the other held orders.
    await expect(inTx(userIds.fm!, () => releaseCheck('111000.00', null, null))).rejects.toThrow(/credit_checks_release_figures_check/);
    // Unbilled 110,000 (60,000 + A) + this 1,000 = 111,000, but B (45,000, still held) left out: does not match.
    await expect(attempt(() => releaseCheck('111000.00', '0.00', '111000.00'))).rejects.toThrow(/CREDIT_CHECK_REQUIRED/);
    // Matching figures (111,000; 156,000 with B) but no approval.
    const exposure = (await get('fm', `/sales/orders/${held.id}/credit-exposure`)).body as Body;
    expect(exposure).toMatchObject({ exposure: '111000.00', otherHeldAmount: '45000.00', exposureAllReleased: '156000.00' });
    await expect(
      attempt(() => releaseCheck(exposure.exposure as string, exposure.otherHeldAmount as string, exposure.exposureAllReleased as string)),
    ).rejects.toThrow(/SEGREGATION_OF_DUTIES/);
    expect((await get('se', `/sales/orders/${held.id}`)).body.status).toBe('ON_CREDIT_HOLD');
  });
});

describe('cancel while nothing is dispatched', () => {
  it('cancels a held order (its approval withdrawn) and a confirmed one; a cancelled order no longer counts', async () => {
    const o = await post('se', '/sales/orders', order({ customerId: ids.cust3, lines: [line({ qty: '90000' })] })); // 900,000
    expect((await post('se', `/sales/orders/${o.body.id}/confirm`)).body.status).toBe('CONFIRMED');
    const o2 = await post('se', '/sales/orders', order({ customerId: ids.cust3, lines: [line({ qty: '20000' })] })); // 900,000 + 200,000
    const held = await post('se', `/sales/orders/${o2.body.id}/confirm`);
    expect(held.body.status).toBe('ON_CREDIT_HOLD');

    expectError(await post('se', `/sales/orders/${o2.body.id}/cancel`, {}), 400, 'VALIDATION_FAILED');
    expectError(await post('fm', `/sales/orders/${o2.body.id}/cancel`, { reason: 'Not mine' }), 403, 'FORBIDDEN');
    expectOk(await post('se', `/sales/orders/${o2.body.id}/cancel`, { reason: 'Customer will pay first' }));
    expect((await get('fm', `/core/approvals/${held.body.approvalId}`)).body.status).not.toBe('PENDING');
    expectError(await approve(held.body.approvalId, 'fm'), 409, 'INVALID_TRANSITION');

    expectOk(await post('se', `/sales/orders/${o.body.id}/cancel`, { reason: 'Customer cancelled the tender' }));
    expectError(await post('se', `/sales/orders/${o.body.id}/cancel`, { reason: 'Again' }), 409, 'RECORD_LOCKED');
    // The 900,000 no longer counts: 200,000 alone passes.
    const o3 = await post('se', '/sales/orders', order({ customerId: ids.cust3, lines: [line({ qty: '20000' })] }));
    expect((await post('se', `/sales/orders/${o3.body.id}/confirm`)).body).toMatchObject({ status: 'CONFIRMED', creditCheck: { unbilledOrders: '0.00' } });
    expect(await statusHistory(o.body.id)).toEqual(['->DRAFT', 'DRAFT>CONFIRMED', 'CONFIRMED>CANCELLED']);
  });
});

describe('the database refuses the shortcuts (0049)', () => {
  it('confirms only with a matching credit check, the source price and within the limit', async () => {
    const draft = (await post('se', '/sales/orders', order({ customerId: ids.cust3, lines: [line({ qty: '10' })] }))).body as Body;
    const confirmSql = `UPDATE sales.sales_orders SET status = 'CONFIRMED', confirmed_by = 1, confirmed_at = now(), rate_date = order_date WHERE id = $1`;
    // No credit check.
    await expect(
      inTx('1', async () => {
        await history('sales.sales_orders', draft.id as string, 'DRAFT', 'CONFIRMED');
        await client.query(confirmSql, [draft.id]);
      }),
    ).rejects.toThrow(/CREDIT_CHECK_REQUIRED/);
    // A check that does not match the ledger (open AR left out).
    await expect(
      inTx('1', async () => {
        await client.query(
          `INSERT INTO sales.credit_checks (order_id, checked_on, credit_limit, open_ar, unbilled_orders, order_amount, exposure, excess, result,
                                            kind, other_held_amount, exposure_all_released)
           VALUES ($1, $2, 1000000, 0, 0, 100, 100, 0, 'PASS', 'CONFIRM', 0, 100)`,
          [draft.id, TODAY],
        );
        await history('sales.sales_orders', draft.id as string, 'DRAFT', 'CONFIRMED');
        await client.query(confirmSql, [draft.id]);
      }),
    ).rejects.toThrow(/CREDIT_CHECK_REQUIRED/);
    // A typed price.
    const lineId = (draft.lines as Body[])[0]!.id;
    await expect(
      inTx('1', async () => {
        await client.query(`UPDATE sales.sales_order_lines SET unit_price = 1, line_amount = 10 WHERE id = $1`, [lineId]);
        await client.query(`UPDATE sales.sales_orders SET total_amount = 10 WHERE id = $1`, [draft.id]);
        await history('sales.sales_orders', draft.id as string, 'DRAFT', 'CONFIRMED');
        await client.query(confirmSql, [draft.id]);
      }),
    ).rejects.toThrow(/PRICE_MISMATCH/);
    // A credit check that matches the ledger (the DB's own figures) but says HOLD: the order cannot be CONFIRMED
    // straight from DRAFT; and a PASS check cannot put an order on credit hold.
    const ledgerCheck = (orderId: string, result: 'PASS' | 'HOLD') =>
      client.query(
        `INSERT INTO sales.credit_checks (order_id, checked_on, credit_limit, open_ar, unbilled_orders, order_amount, exposure, excess, result,
                                          kind, other_held_amount, exposure_all_released)
         SELECT o.id, o.order_date, c.credit_limit, f.ar, f.ub, f.amt, f.ar + f.ub + f.amt, greatest(0, f.ar + f.ub + f.amt - c.credit_limit),
                $2, 'CONFIRM', f.held, f.ar + f.ub + f.amt + f.held
           FROM sales.sales_orders o
           JOIN master.customers c ON c.id = o.customer_id
          CROSS JOIN LATERAL (SELECT sales.open_ar(o.customer_id) AS ar, sales.unbilled_orders(o.customer_id, o.id) AS ub,
                                     round(o.total_amount * o.exchange_rate, 2) AS amt, sales.held_orders(o.customer_id, o.id) AS held) f
          WHERE o.id = $1`,
        [orderId, result],
      );
    const over = (await post('se', '/sales/orders', order({ customerId: ids.cust2, lines: [line({ qty: '10000' })] }))).body as Body; // 100,000 > 50,000
    await expect(
      inTx('1', async () => {
        await ledgerCheck(over.id as string, 'HOLD');
        await history('sales.sales_orders', over.id as string, 'DRAFT', 'CONFIRMED');
        await client.query(confirmSql, [over.id]);
      }),
    ).rejects.toThrow(/CREDIT_LIMIT_EXCEEDED/);
    await expect(
      inTx('1', async () => {
        await ledgerCheck(draft.id as string, 'PASS');
        await history('sales.sales_orders', draft.id as string, 'DRAFT', 'ON_CREDIT_HOLD');
        await client.query(confirmSql.replace(`'CONFIRMED'`, `'ON_CREDIT_HOLD'`), [draft.id]);
      }),
    ).rejects.toThrow(/CREDIT_LIMIT_EXCEEDED/);
    expect((await get('se', `/sales/orders/${over.id}`)).body.status).toBe('DRAFT');
    // A held order is not CONFIRMED without its approval; dispatch statuses come with M7.
    await expect(
      inTx('1', async () => {
        await history('sales.sales_orders', ids.o1!, 'CONFIRMED', 'DISPATCHED');
        await client.query(`UPDATE sales.sales_orders SET status = 'DISPATCHED' WHERE id = $1`, [ids.o1]);
      }),
    ).rejects.toThrow(/INVALID_TRANSITION/);
  });

  it('keeps confirmed orders, their lines and credit checks fixed', async () => {
    const lineId = ((await get('se', `/sales/orders/${ids.o1}`)).body.lines as Body[])[0]!.id;
    await expect(inTx('1', () => client.query(`UPDATE sales.sales_orders SET notes = 'x' WHERE id = $1`, [ids.o1]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx('1', () => client.query(`UPDATE sales.sales_order_lines SET qty = 1, line_amount = 10 WHERE id = $1`, [lineId]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx('1', () => client.query(`DELETE FROM sales.sales_order_lines WHERE id = $1`, [lineId]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx('1', () => client.query(`UPDATE sales.credit_checks SET excess = 0 WHERE order_id = $1`, [ids.o1]))).rejects.toThrow(/APPEND_ONLY/);
    await expect(inTx('1', () => client.query(`DELETE FROM sales.credit_checks WHERE order_id = $1`, [ids.o1]))).rejects.toThrow();
    await expect(inTx('1', () => client.query(`DELETE FROM sales.sales_orders WHERE id = $1`, [ids.o1]))).rejects.toThrow();
    await expect(
      inTx('1', () =>
        client.query(`INSERT INTO sales.sales_orders (doc_no, customer_id, order_date, currency, status) VALUES ('SO-X', $1, $2, 'PKR', 'CONFIRMED')`, [ids.cust, TODAY]),
      ),
    ).rejects.toThrow(/INVALID_TRANSITION/);
  });
});
