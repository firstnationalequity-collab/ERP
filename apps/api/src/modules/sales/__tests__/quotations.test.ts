// Quotations (M5 task 3; 0047): cost sheet per 1,000, discount approval (QUOTATION_DISCOUNT), versions, MRP cap.
// Happy paths and every refusal, through HTTP with the seeded roles; DB backstops with raw SQL.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday, setTestToday, testTodayInForce } from '../../../core/dates';
import { resetTestToday } from '../../../test/clock';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { priceLine } from '../quotations.service';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'patch', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const patch = (who: string, url: string, body: unknown) => call('patch', who, url, body);
const sig = (meaning: 'APPROVED' | 'REJECTED', reason = 'Reviewed the cost sheet') => ({ password: TEST_PASSWORD, meaning, reason });

function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: (res.body as { error?: { code?: string } }).error?.code }).toEqual({ status, code });
}
function expectOk(res: request.Response, status = 200): void {
  expect({ status: res.status, error: (res.body as { error?: unknown }).error }).toEqual({ status, error: undefined });
}

const TODAY = companyToday();
const day = (n: number) => addDays(TODAY, n);

/** Run `work` as if today were day(n) (test clock, 0046), then return to the fixed test date. */
async function atDay<T>(n: number, work: () => Promise<T>): Promise<T> {
  setTestToday(day(n));
  try {
    return await work();
  } finally {
    resetTestToday();
  }
}

async function inTx(userId: string, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    // The test clock reaches raw SQL too (withTransaction does the same).
    const testDay = testTodayInForce();
    if (testDay) await client.query(`SELECT set_config('app.test_today', $1, true)`, [testDay]);
    await work();
    await client.query('COMMIT');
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
    `SELECT from_status AS f, to_status AS t FROM core.status_history WHERE entity_table = 'sales.quotations' AND entity_id = $1 ORDER BY id`,
    [id],
  );
  return rows.map((r) => `${r.f ?? '-'}>${r.t}`);
}
/** Raw SQL as SYSTEM, for the DB backstops. */
const asSystem = (text: string, values: unknown[] = []) => inTx('1', async () => void (await client.query(text, values)));

const sheet = (over: Body = {}) => ({ rmCost: '4000', pmCost: '1500', conversionCost: '1200', overheadCost: '800', margin: '1500', ...over });
const tabLine = (over: Body = {}) => ({ itemId: ids.fg, uomId: ids.tab, qty: '10000', unitPrice: '9.70', costSheet: sheet(), ...over });
// Valid to day 9: a later test records a lower MRP from day 10.
const quote = (over: Body = {}) => ({ customerId: ids.cust, validUntil: day(9), lines: [tabLine()], ...over });

async function approve(approvalId: string, who: string): Promise<request.Response> {
  return post(who, `/core/approvals/${approvalId}/approve`, { signature: sig('APPROVED') });
}
/** Create as `who`, submit as `who`, approve as `approver`: an APPROVED quotation. */
async function approvedQuote(body: Body = quote(), who = 'se', approver = 'sm'): Promise<Body> {
  const q = await post(who, '/sales/quotations', body);
  expectOk(q, 201);
  const sub = await post(who, `/sales/quotations/${q.body.id}/submit`);
  expectOk(sub);
  expectOk(await approve(sub.body.approvalId, approver));
  return (await get('se', `/sales/quotations/${q.body.id}`)).body as Body;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['se', ['SALES_EXECUTIVE']],
    ['se2', ['SALES_EXECUTIVE']],
    ['sm', ['SALES_MANAGER']],
    ['sm2', ['SALES_MANAGER']],
    ['sesm', ['SALES_EXECUTIVE', 'SALES_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['ceo', ['CEO']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `q_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `q_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }

  // Master data as SYSTEM (customers, units, FG items, products); prices and MRPs through their own approvals below.
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.pack = await one(`INSERT INTO master.uoms (code, name) VALUES ('PACK10', 'Pack of 10') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.fgCat = await one(mappedCategorySql('FG', 'Finished goods'));
    for (const [key, code, status, toll] of [
      ['cust', 'CITY', 'ACTIVE', false],
      ['cust2', 'METRO', 'ACTIVE', false],
      ['toll', 'TOLLCO', 'ACTIVE', true],
      ['draftCust', 'NEWCO', 'DRAFT', false],
    ] as const) {
      ids[key] = await one(`INSERT INTO master.customers (code, name, ntn, is_toll_customer, status) VALUES ($1, $1, '1234567', $3, $2) RETURNING id`, [
        code,
        status,
        toll,
      ]);
      await history('master.customers', ids[key]!, null, status);
    }
  });
  for (const [key, code] of [['fg', 'FG-PARA'], ['fgToll', 'FG-TOLL'], ['fgBare', 'FG-NOPROD']] as const) {
    await inTx(userIds.wm!, async () => {
      ids[key] = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, 'FG', $2, $3, 'DRAFT') RETURNING id`, [
        code,
        ids.fgCat,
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
    ids.product = await one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [ids.fg]);
    ids.tollProduct = await one(`INSERT INTO master.products (item_id, customer_id) VALUES ($1, $2) RETURNING id`, [ids.fgToll, ids.toll]);
    // 1 pack = 10 tablets for FG-PARA.
    await client.query(`INSERT INTO master.uom_conversions (item_id, from_uom_id, to_uom_id, factor) VALUES ($1, $2, $3, 10)`, [ids.fg, ids.pack, ids.tab]);
  });

  // General PKR trade price: FG-PARA 10.00 per tablet (approved by a second Sales Manager).
  const pl = await post('sm', '/master/price-lists', { code: 'TP', name: 'Trade price', validFrom: TODAY });
  expectOk(pl, 201);
  expectOk(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId: ids.fg, uomId: ids.tab, unitPrice: '10' }), 201);
  const sub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
  expectOk(sub);
  expectOk(await post('sm2', `/core/approvals/${sub.body.approvalId}/approve`, { signature: sig('APPROVED') }));
  // MRP PKR 150 per pack of 10 (15.00 per tablet), QA countersigned.
  const mrp = await post('sm', `/master/products/${ids.product}/mrps`, {
    uomId: ids.pack,
    mrp: '150',
    effectiveFrom: day(-60),
    notificationRef: 'SRO 1234(I)/2026',
    reason: 'DRAP notification',
    countersign: { username: 'q_qam', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Checked against the SRO' },
  });
  expectOk(mrp, 201);
}, 60_000);

afterAll(async () => {
  resetTestToday();
  await client.end();
});

describe('cost sheet arithmetic (per 1,000 of the line unit)', () => {
  it('prices the sheet, measures the discount against the list price (else the sheet price), never below zero', () => {
    const s = { rmCost: '4000.00', pmCost: '1500.00', conversionCost: '1200.00', overheadCost: '800.00', margin: '1500.00' };
    expect(priceLine(s, '10000', '9.70', '10.000000')).toEqual({
      costPer1000: '7500.00',
      sheetPer1000: '9000.00',
      sheetPrice: '9.000000',
      referencePrice: '10.000000',
      discountPercent: '3.0000',
      lineAmount: '97000.00',
      belowCost: false,
    });
    expect(priceLine(s, '3', '8.10', null)).toMatchObject({ referencePrice: '9.000000', discountPercent: '10.0000', lineAmount: '24.30' });
    expect(priceLine(s, '1', '12', '10')).toMatchObject({ discountPercent: '0.0000' }); // above list: no discount
    expect(priceLine(s, '1', '7.4999', null)).toMatchObject({ belowCost: true });
    expect(priceLine(s, '3', '6', '9')).toMatchObject({ discountPercent: '33.3333' });
  });
});

describe('quotations (sales.quotation.manage)', () => {
  it('drafts a quotation priced from the approved list on its date, with a cost sheet per line', async () => {
    const res = await post('se', '/sales/quotations', quote({ notes: 'Annual tender' }));
    expectOk(res, 201);
    ids.q1 = res.body.id;
    expect(res.body).toMatchObject({
      version: 1,
      supersedesId: null,
      supersededById: null,
      customerCode: 'CITY',
      quotationDate: TODAY,
      validUntil: day(9),
      currency: 'PKR',
      totalAmount: '97000.00',
      maxDiscountPercent: '3.0000',
      status: 'DRAFT',
      submittedBy: null,
      approvalId: null,
    });
    expect(res.body.docNo).toMatch(/^QT-\d{4}-00001$/);
    expect(res.body.lines).toEqual([
      expect.objectContaining({
        lineNo: 1,
        itemCode: 'FG-PARA',
        uomCode: 'TAB',
        qty: '10000.0000',
        costSheet: { rmCost: '4000.00', pmCost: '1500.00', conversionCost: '1200.00', overheadCost: '800.00', margin: '1500.00', rmSource: 'MANUAL', pmSource: 'MANUAL' },
        rmFormulaCost: null,
        costGaps: [{ code: 'NO_APPROVED_FORMULA' }],
        costPer1000: '7500.00',
        sheetPer1000: '9000.00',
        sheetPrice: '9.000000',
        listPrice: '10.000000',
        priceListCode: 'TP',
        referencePrice: '10.000000',
        unitPrice: '9.700000',
        discountPercent: '3.0000',
        lineAmount: '97000.00',
        belowCost: false,
        mrp: '15.000000',
        mrpWarning: null,
      }),
    ]);
    expect(await statusHistory(ids.q1!)).toEqual(['->DRAFT']);

    // A unit with no list price: the discount is measured against the sheet price; the MRP converts to the pack.
    const pack = await patch('se', `/sales/quotations/${ids.q1}`, quote({ lines: [tabLine(), tabLine({ uomId: ids.pack, qty: '500', unitPrice: '81' })] }));
    expectOk(pack);
    expect(pack.body.lines[1]).toMatchObject({ uomCode: 'PACK10', listPrice: null, referencePrice: '9.000000', discountPercent: '0.0000', mrp: '150.000000' });
    expect(pack.body.totalAmount).toBe('137500.00');
    expectOk(await patch('se', `/sales/quotations/${ids.q1}`, quote()));
  });

  it('refuses what cannot be quoted', async () => {
    expectError(await post('ceo', '/sales/quotations', quote()), 403, 'FORBIDDEN');
    expectError(await post('sm', '/sales/quotations', quote()), 403, 'FORBIDDEN');
    expectError(await post('se', '/sales/quotations', quote({ lines: [] })), 400, 'VALIDATION_FAILED');
    expectError(
      await post('se', '/sales/quotations', quote({ lines: [tabLine({ costSheet: sheet({ rmCost: '0', pmCost: '0', conversionCost: '0', overheadCost: '0' }) })] })),
      400,
      'VALIDATION_FAILED',
    );
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ unitPrice: '9.1234567' })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ unitPrice: 9.7 })] })), 400, 'VALIDATION_FAILED'); // never a JS number
    expectError(await post('se', '/sales/quotations', quote({ validUntil: day(-1) })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ validUntil: day(366) })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ customerId: ids.draftCust })), 422, 'CUSTOMER_NOT_ACTIVE');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ itemId: ids.fgBare })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ itemId: ids.fgToll })] })), 400, 'VALIDATION_FAILED'); // another customer's contract product
    // Its own customer, but no signed quality agreement (M5 task 5, 0051; quality-agreement.test.ts).
    expectError(await post('se', '/sales/quotations', quote({ customerId: ids.toll, lines: [tabLine({ itemId: ids.fgToll })] })), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ uomId: ids.kg })] })), 400, 'VALIDATION_FAILED');
    // The MRP caps every PKR price: 15.00 per tablet, 150 per pack.
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ unitPrice: '15.01' })] })), 422, 'PRICE_ABOVE_MRP');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tabLine({ uomId: ids.pack, unitPrice: '151' })] })), 422, 'PRICE_ABOVE_MRP');
    // Exports are not capped by the MRP.
    expectOk(await post('se', '/sales/quotations', quote({ currency: 'USD', lines: [tabLine({ unitPrice: '20' })] })), 201);
  });

  it('submits for approval: up to 5% discount needs one Sales Manager who neither created nor submitted it', async () => {
    const sub = await post('se', `/sales/quotations/${ids.q1}/submit`);
    expectOk(sub);
    expect(sub.body).toMatchObject({ status: 'PENDING_APPROVAL', submittedBy: userIds.se, quotationDate: TODAY });
    const approval = (await get('sm', `/core/approvals/${sub.body.approvalId}`)).body;
    expect(approval).toMatchObject({ docType: 'QUOTATION_DISCOUNT', docTable: 'sales.quotations', measure: 'PERCENT', measuredValue: '3.0000' });
    expect(approval.steps.map((s: Body) => [s.stepNo, s.roleCode])).toEqual([[1, 'SALES_MANAGER']]);
    // Waiting: nothing changes.
    expectError(await patch('se', `/sales/quotations/${ids.q1}`, quote()), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/quotations/${ids.q1}/submit`), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/quotations/${ids.q1}/send`), 409, 'RECORD_LOCKED');
    expectError(await approve(sub.body.approvalId, 'se'), 403, 'SEGREGATION_OF_DUTIES'); // the submitter
    expectError(await approve(sub.body.approvalId, 'se2'), 403, 'FORBIDDEN'); // not a Sales Manager

    // Creator ≠ approver even when someone else submitted it.
    const mine = await post('sesm', '/sales/quotations', quote());
    const sub2 = await post('se', `/sales/quotations/${mine.body.id}/submit`);
    expectError(await approve(sub2.body.approvalId, 'sesm'), 403, 'SEGREGATION_OF_DUTIES');
    expectOk(await approve(sub2.body.approvalId, 'sm2'));

    expectOk(await approve(sub.body.approvalId, 'sm'));
    const q = (await get('se', `/sales/quotations/${ids.q1}`)).body;
    expect(q.status).toBe('APPROVED');
    expect(await statusHistory(ids.q1!)).toEqual(['->DRAFT', 'DRAFT>PENDING_APPROVAL', 'PENDING_APPROVAL>APPROVED']);
  });

  it('sends a discount above 5% to the Sales Manager and then the Finance Manager; a rejection returns it to DRAFT', async () => {
    const q = await post('se', '/sales/quotations', quote({ lines: [tabLine({ unitPrice: '9.40' })] })); // 6% off list
    expect(q.body.maxDiscountPercent).toBe('6.0000');
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    const approval = (await get('sm', `/core/approvals/${sub.body.approvalId}`)).body;
    expect(approval.steps.map((s: Body) => [s.stepNo, s.roleCode])).toEqual([
      [1, 'SALES_MANAGER'],
      [2, 'FINANCE_MANAGER'],
    ]);
    expectOk(await approve(sub.body.approvalId, 'sm'));
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('PENDING_APPROVAL');
    expectOk(await post('fm', `/core/approvals/${sub.body.approvalId}/reject`, { signature: sig('REJECTED', 'Discount too deep for this volume') }));
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('DRAFT');

    // Back in DRAFT: priced at 4% off, the Sales Manager alone approves it.
    const fixed = await patch('se', `/sales/quotations/${q.body.id}`, quote({ lines: [tabLine({ unitPrice: '9.60' })] }));
    expect(fixed.body.maxDiscountPercent).toBe('4.0000');
    const again = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expect((await get('sm', `/core/approvals/${again.body.approvalId}`)).body.steps).toHaveLength(1);
    expectOk(await approve(again.body.approvalId, 'sm2'));
    expect(await statusHistory(q.body.id)).toEqual([
      '->DRAFT',
      'DRAFT>PENDING_APPROVAL',
      'PENDING_APPROVAL>DRAFT',
      'DRAFT>PENDING_APPROVAL',
      'PENDING_APPROVAL>APPROVED',
    ]);
  });

  it('is locked once approved: SENT and ACCEPTED while valid, LOST with a reason', async () => {
    expectError(await patch('se', `/sales/quotations/${ids.q1}`, quote()), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/quotations/${ids.q1}/accept`), 409, 'RECORD_LOCKED'); // not SENT yet
    expectError(await post('sm', `/sales/quotations/${ids.q1}/send`), 403, 'FORBIDDEN');
    expectOk(await post('se', `/sales/quotations/${ids.q1}/send`));
    expectOk(await post('se2', `/sales/quotations/${ids.q1}/accept`));
    expect((await get('se', `/sales/quotations/${ids.q1}`)).body.status).toBe('ACCEPTED');
    expectError(await post('se', `/sales/quotations/${ids.q1}/lost`, { reason: 'Changed mind' }), 409, 'RECORD_LOCKED');
    expectError(await post('se', `/sales/quotations/${ids.q1}/revise`, { reason: 'Customer asked again' }), 409, 'RECORD_LOCKED');

    const lost = await approvedQuote();
    expectError(await post('se', `/sales/quotations/${lost.id}/lost`), 400, 'VALIDATION_FAILED');
    expectOk(await post('se', `/sales/quotations/${lost.id}/lost`, { reason: 'Competitor cheaper' }));
    expect(await statusHistory(lost.id as string)).toEqual(['->DRAFT', 'DRAFT>PENDING_APPROVAL', 'PENDING_APPROVAL>APPROVED', 'APPROVED>LOST']);
    const draft = await post('se', '/sales/quotations', quote());
    expectError(await post('se', `/sales/quotations/${draft.body.id}/lost`, { reason: 'Never sent' }), 409, 'INVALID_TRANSITION');
  });

  it('refuses to approve, send or accept a quotation past its valid-until day (test clock)', async () => {
    const q = await post('se', '/sales/quotations', quote({ validUntil: day(5) }));
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    await atDay(6, async () => {
      expectError(await approve(sub.body.approvalId, 'sm'), 422, 'QUOTATION_EXPIRED');
    });
    expectOk(await approve(sub.body.approvalId, 'sm'));
    await atDay(6, async () => {
      expectError(await post('se', `/sales/quotations/${q.body.id}/send`), 422, 'QUOTATION_EXPIRED');
      await expect(asSystem(`UPDATE sales.quotations SET status = 'SENT' WHERE id = $1`, [q.body.id])).rejects.toThrow(/QUOTATION_EXPIRED/);
      // LOST stays possible.
      expectOk(await post('se', `/sales/quotations/${q.body.id}/lost`, { reason: 'Expired unanswered' }));
    });
  });

  it('re-checks the MRP when approving: a lower MRP recorded while it waited stops it', async () => {
    const q = await post('se', '/sales/quotations', quote({ validUntil: day(30) }));
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(
      await post('sm', `/master/products/${ids.product}/mrps`, {
        uomId: ids.pack,
        mrp: '90',
        effectiveFrom: day(10),
        notificationRef: 'SRO 99(I)/2026',
        reason: 'DRAP price reduction',
        countersign: { username: 'q_qam', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Checked against the SRO' },
      }),
      201,
    );
    expectError(await approve(sub.body.approvalId, 'sm'), 422, 'PRICE_ABOVE_MRP');
    expectOk(await post('sm', `/core/approvals/${sub.body.approvalId}/reject`, { signature: sig('REJECTED', 'Reprice under the new MRP') }));
    // Valid only until the day before the new MRP: 9.70 is fine.
    expectOk(await patch('se', `/sales/quotations/${q.body.id}`, quote()));
    const again = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(await approve(again.body.approvalId, 'sm'));
    expectError(await patch('se', `/sales/quotations/${q.body.id}`, quote()), 409, 'RECORD_LOCKED');
    // Past day 10 a new quotation is capped at 9.00 per tablet.
    expectError(await post('se', '/sales/quotations', quote({ validUntil: day(10) })), 422, 'PRICE_ABOVE_MRP');
  });
});

describe('customer enquiries', () => {
  const enquiry = () => ({ customerId: ids.cust, itemId: ids.fg, uomId: ids.tab, strength: '500 mg', pack: '30 tablets', qty: '10000' });

  it('records, finds and converts an enquiry through the standard quotation workflow exactly once', async () => {
    const opened = await post('se', '/sales/enquiries', enquiry());
    expectOk(opened, 201);
    const id = opened.body.id as string;
    expect(opened.body).toMatchObject({ ...enquiry(), qty: '10000.0000', status: 'OPEN', quotationId: null });
    const listed = await get('se', '/sales/enquiries?status=OPEN&search=City');
    expectOk(listed);
    expect(listed.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expectError(await post('se', '/sales/quotations', quote({ enquiryId: id, lines: [tabLine({ qty: '9999' })] })), 400, 'VALIDATION_FAILED');
    expect((await get('se', `/sales/enquiries/${id}`)).body.status).toBe('OPEN');
    const converted = await post('se', '/sales/quotations', quote({ enquiryId: id }));
    expectOk(converted, 201);
    expect((await get('se', `/sales/enquiries/${id}`)).body).toMatchObject({ status: 'CONVERTED', quotationId: converted.body.id });
    expectError(await post('se', '/sales/quotations', quote({ enquiryId: id })), 409, 'INVALID_TRANSITION');
    await expect(asSystem("UPDATE sales.enquiries SET strength='100mg' WHERE id=$1", [id])).rejects.toThrow('RECORD_LOCKED');
  });

  it('requires sales permissions and substantive details and refuses conversion after cancellation', async () => {
    expectError(await post('wm', '/sales/enquiries', enquiry()), 403, 'FORBIDDEN');
    expectError(await post('se', '/sales/enquiries', { ...enquiry(), strength: '' }), 400, 'VALIDATION_FAILED');
    const opened = await post('se', '/sales/enquiries', enquiry());
    expectOk(opened, 201);
    const id = opened.body.id as string;
    expectOk(await post('se', `/sales/enquiries/${id}/cancel`, { reason: 'Customer withdrew their request' }));
    expect((await get('se', `/sales/enquiries/${id}`)).body.status).toBe('CANCELLED');
    expectError(await post('se', '/sales/quotations', quote({ enquiryId: id })), 409, 'INVALID_TRANSITION');
  });
});

describe('quotation versions (approved = locked; a change is a new version)', () => {
  it('revises an APPROVED or SENT quotation into a new DRAFT version; the old version moves no more', async () => {
    const v1 = await approvedQuote(quote({ validUntil: day(9) }));
    expectOk(await post('se', `/sales/quotations/${v1.id}/send`));
    expectError(await post('se', `/sales/quotations/${v1.id}/revise`), 400, 'VALIDATION_FAILED'); // a reason
    expectError(await post('sm', `/sales/quotations/${v1.id}/revise`, { reason: 'Customer wants 20,000' }), 403, 'FORBIDDEN');
    const v2 = await post('se', `/sales/quotations/${v1.id}/revise`, { reason: 'Customer wants 20,000' });
    expectOk(v2, 201);
    expect(v2.body).toMatchObject({
      docNo: v1.docNo,
      version: 2,
      supersedesId: v1.id,
      revisionReason: 'Customer wants 20,000',
      status: 'DRAFT',
      customerId: ids.cust,
      totalAmount: '97000.00',
    });
    expect(v2.body.lines).toHaveLength(1);
    expect(await statusHistory(v2.body.id)).toEqual(['->DRAFT']);
    expect((await get('se', `/sales/quotations/${v1.id}`)).body).toMatchObject({ status: 'SENT', supersededById: v2.body.id });

    // The replaced version: no send / accept / lost / second revision.
    expectError(await post('se', `/sales/quotations/${v1.id}/accept`), 409, 'QUOTATION_SUPERSEDED');
    expectError(await post('se', `/sales/quotations/${v1.id}/lost`, { reason: 'Gone' }), 409, 'QUOTATION_SUPERSEDED');
    expectError(await post('se', `/sales/quotations/${v1.id}/revise`, { reason: 'Again' }), 409, 'QUOTATION_SUPERSEDED');
    await expect(asSystem(`UPDATE sales.quotations SET status = 'ACCEPTED' WHERE id = $1`, [v1.id])).rejects.toThrow(/QUOTATION_SUPERSEDED/);

    // The new version keeps the customer and currency; anything else may change, then it goes through approval again.
    expectError(await patch('se', `/sales/quotations/${v2.body.id}`, quote({ customerId: ids.cust2 })), 400, 'VALIDATION_FAILED');
    expectError(await patch('se', `/sales/quotations/${v2.body.id}`, quote({ currency: 'USD' })), 400, 'VALIDATION_FAILED');
    const edited = await patch('se', `/sales/quotations/${v2.body.id}`, quote({ validUntil: day(9), lines: [tabLine({ qty: '20000', unitPrice: '9.50' })] }));
    expect(edited.body).toMatchObject({ totalAmount: '190000.00', maxDiscountPercent: '5.0000', version: 2 });
    const sub = await post('se', `/sales/quotations/${v2.body.id}/submit`);
    expect((await get('sm', `/core/approvals/${sub.body.approvalId}`)).body.docNo).toBe(`${v1.docNo} v2`);
    expectOk(await approve(sub.body.approvalId, 'sm'));

    const latest = await get('se', `/sales/quotations?latestOnly=true&search=${v1.docNo}`);
    expect(latest.body.items.map((q: Body) => q.version)).toEqual([2]);
    expect((await get('se', `/sales/quotations?search=${v1.docNo}`)).body.items.map((q: Body) => q.version)).toEqual([2, 1]);
    expectError(await get('wm', '/sales/quotations'), 403, 'FORBIDDEN');
  });
});

describe('the database refuses the shortcuts (0047)', () => {
  it('guards status, locks and the line arithmetic', async () => {
    const draft = (await post('se', '/sales/quotations', quote())).body as Body;
    const lineId = (draft.lines as Body[])[0]!.id;
    await expect(
      asSystem(`INSERT INTO sales.quotations (doc_no, customer_id, quotation_date, valid_until, currency, status) VALUES ('QT-X', $1, $2, $2, 'PKR', 'APPROVED')`, [
        ids.cust,
        TODAY,
      ]),
    ).rejects.toThrow(/INVALID_TRANSITION/);
    await expect(asSystem(`UPDATE sales.quotations SET status = 'APPROVED' WHERE id = $1`, [draft.id])).rejects.toThrow(/SEGREGATION_OF_DUTIES/);
    await expect(asSystem(`UPDATE sales.quotations SET status = 'SENT' WHERE id = $1`, [draft.id])).rejects.toThrow(/INVALID_TRANSITION/);
    await expect(asSystem(`UPDATE sales.quotation_lines SET discount_percent = 0 WHERE id = $1`, [lineId])).rejects.toMatchObject({ code: '23514' });
    await expect(asSystem(`UPDATE sales.quotation_lines SET line_amount = 1 WHERE id = $1`, [lineId])).rejects.toMatchObject({ code: '23514' });
    await expect(asSystem(`UPDATE sales.quotation_lines SET unit_price = 16, line_amount = round(qty * 16, 2), discount_percent = 0 WHERE id = $1`, [lineId])).rejects.toThrow(
      /PRICE_ABOVE_MRP/,
    );
    await expect(asSystem(`UPDATE sales.quotation_lines SET item_id = $2 WHERE id = $1`, [lineId, ids.fgToll])).rejects.toThrow(/contract product/);
    await expect(asSystem(`DELETE FROM sales.quotations WHERE id = $1`, [draft.id])).rejects.toThrow();

    const approved = await approvedQuote();
    const approvedLine = (approved.lines as Body[])[0]!.id;
    await expect(asSystem(`UPDATE sales.quotations SET valid_until = valid_until + 1 WHERE id = $1`, [approved.id])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(asSystem(`UPDATE sales.quotation_lines SET notes = 'x' WHERE id = $1`, [approvedLine])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(asSystem(`DELETE FROM sales.quotation_lines WHERE id = $1`, [approvedLine])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(asSystem(`UPDATE sales.quotations SET status = 'DRAFT' WHERE id = $1`, [approved.id])).rejects.toThrow(/INVALID_TRANSITION/);
  });
});
