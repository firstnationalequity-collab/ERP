// Quality-agreement block on contract (toll) products (M5 task 5; 0051; details agent defaults PENDING OWNER):
// a contract product is quoted or ordered only while its quality agreement (QA-countersigned date on the product)
// is signed on or before the document's date: line save, quotation submit / approve / send / accept, order confirm
// and credit-hold release. Own products are not affected. Happy paths and every refusal; DB backstops with raw SQL.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
const day = (n: number) => addDays(TODAY, n);

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'patch', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const patch = (who: string, url: string, body: unknown) => call('patch', who, url, body);
const sig = (meaning: 'APPROVED' | 'REJECTED', reason = 'Checked') => ({ password: TEST_PASSWORD, meaning, reason });
const approve = (approvalId: string, who: string) => post(who, `/core/approvals/${approvalId}/approve`, { signature: sig('APPROVED') });
const countersign = { username: 'qa_qam', password: TEST_PASSWORD, meaning: 'APPROVED' as const, reason: 'Quality agreement checked' };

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

/** The contract product's agreement date, set by the Sales Manager with the QA Manager's countersign. */
async function signAgreement(on: string | null): Promise<void> {
  expectOk(await patch('sm', `/master/products/${ids.tollProduct}`, { qualityAgreementSignedOn: on, countersign }));
}

const sheet = { rmCost: '2000', pmCost: '1000', conversionCost: '1000', overheadCost: '500', margin: '500' };
// Owner 03-12 (0070): toll products are quoted per 1,000 units (5,000 per 1,000 = 5.00 a tablet).
const tollLine = (over: Body = {}) => ({ itemId: ids.fgToll, uomId: ids.tab, qty: '1000', pricePer1000: '5000', costSheet: sheet, ...over });
const quote = (over: Body = {}) => ({ customerId: ids.toll, validUntil: day(20), lines: [tollLine()], ...over });
const order = (over: Body = {}) => ({ customerId: ids.toll, lines: [{ itemId: ids.fgToll, uomId: ids.tab, qty: '1000' }], ...over });

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['se', ['SALES_EXECUTIVE']],
    ['sm', ['SALES_MANAGER']],
    ['sm2', ['SALES_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qam', ['QA_MANAGER']],
  ] as const) {
    userIds[name] = await createTestUser({ username: `qa_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `qa_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.cat = await one(mappedCategorySql('FG', 'Finished goods'));
    for (const [key, code, toll] of [['toll', 'TOLLCO', true], ['city', 'CITY', false]] as const) {
      ids[key] = await one(
        `INSERT INTO master.customers (code, name, ntn, is_toll_customer, status, credit_limit) VALUES ($1, $1, '1234567', $2, 'ACTIVE', 100000) RETURNING id`,
        [code, toll],
      );
      await history('master.customers', ids[key]!, null, 'ACTIVE');
    }
  });
  for (const [key, code] of [['fgToll', 'FG-TOLL'], ['fgOwn', 'FG-OWN']] as const) {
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
    // FG-TOLL is TOLLCO's contract product, with no quality agreement yet; FG-OWN is an own product.
    ids.tollProduct = await one(`INSERT INTO master.products (item_id, customer_id) VALUES ($1, $2) RETURNING id`, [ids.fgToll, ids.toll]);
    await client.query(`INSERT INTO master.products (item_id) VALUES ($1)`, [ids.fgOwn]);
  });
  // General prices from today: FG-TOLL 5.00 (conversion), FG-OWN 10.00 per tablet.
  const pl = await post('sm', '/master/price-lists', { code: 'TP', name: 'Trade price', validFrom: TODAY });
  expectOk(pl, 201);
  for (const [itemId, unitPrice] of [[ids.fgToll, '5'], [ids.fgOwn, '10']]) {
    expectOk(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId, uomId: ids.tab, unitPrice }), 201);
  }
  const sub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
  expectOk(sub);
  expectOk(await approve(sub.body.approvalId, 'sm2'));
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('no signed quality agreement: a contract product is neither quoted nor ordered', () => {
  it('refuses quotations and orders of the contract product; own products are not affected', async () => {
    const q = await post('se', '/sales/quotations', quote());
    expectError(q, 422, 'QUALITY_AGREEMENT_REQUIRED');
    expect(q.body.error.details).toMatchObject({ itemCode: 'FG-TOLL', qualityAgreementSignedOn: null, on: TODAY });
    expectError(await post('se', '/sales/orders', order()), 422, 'QUALITY_AGREEMENT_REQUIRED');
    // The same customer may still buy own products.
    expectOk(await post('se', '/sales/quotations', quote({ lines: [tollLine({ itemId: ids.fgOwn, pricePer1000: undefined, unitPrice: '10' })] })), 201);
    expectOk(await post('se', '/sales/orders', order({ lines: [{ itemId: ids.fgOwn, uomId: ids.tab, qty: '10' }] })), 201);
  });

  it('an agreement dated after today does not count yet', async () => {
    await signAgreement(day(1));
    expectError(await post('se', '/sales/quotations', quote()), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await post('se', '/sales/orders', order()), 422, 'QUALITY_AGREEMENT_REQUIRED');
  });
});

describe('signed agreement: quoted and ordered as usual', () => {
  it('quotation submit → approve → send → accept, then an order from it confirms', async () => {
    await signAgreement(TODAY);
    const q = await post('se', '/sales/quotations', quote());
    expectOk(q, 201);
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(sub);
    expectOk(await approve(sub.body.approvalId, 'sm'));
    expectOk(await post('se', `/sales/quotations/${q.body.id}/send`));
    expectOk(await post('se', `/sales/quotations/${q.body.id}/accept`));
    const quoted = (await get('se', `/sales/quotations/${q.body.id}`)).body.lines[0];
    expect(quoted).toMatchObject({ pricePer1000: '5000.000000', unitPrice: '5.000000', lineAmount: '5000.00' });
    const lineId = quoted.id as string;
    const o = await post('se', '/sales/orders', order({ quotationId: q.body.id, lines: [{ itemId: ids.fgToll, uomId: ids.tab, qty: '1000', quotationLineId: lineId }] }));
    expectOk(o, 201);
    // Owner 03-12: the order line takes the per-1,000 price ÷ 1000; the toll invoice bills qty × this (0068, ar.test).
    expect(o.body.lines[0]).toMatchObject({ unitPrice: '5.000000', priceSource: 'QUOTATION', lineAmount: '5000.00' });
    const c = await post('se', `/sales/orders/${o.body.id}/confirm`);
    expectOk(c);
    expect(c.body.status).toBe('CONFIRMED');
  });
});

describe('an agreement withdrawn while documents wait stops their next step', () => {
  it('refuses submit, approval, send, accept, confirm and credit-hold release; LOST and cancel stay possible', async () => {
    await signAgreement(TODAY);
    // Waiting documents: a DRAFT quotation, one PENDING_APPROVAL, one APPROVED, one SENT; a DRAFT order; an order on hold.
    const draftQ = (await post('se', '/sales/quotations', quote())).body;
    const pendingQ = (await post('se', '/sales/quotations', quote())).body;
    const pendingSub = (await post('se', `/sales/quotations/${pendingQ.id}/submit`)).body;
    const approvedQ = (await post('se', '/sales/quotations', quote())).body;
    expectOk(await approve((await post('se', `/sales/quotations/${approvedQ.id}/submit`)).body.approvalId, 'sm'));
    const sentQ = (await post('se', '/sales/quotations', quote())).body;
    expectOk(await approve((await post('se', `/sales/quotations/${sentQ.id}/submit`)).body.approvalId, 'sm'));
    expectOk(await post('se', `/sales/quotations/${sentQ.id}/send`));
    const draftO = (await post('se', '/sales/orders', order())).body;
    // 5,000 already confirmed + 150,000 > 100,000: on hold.
    const heldO = (await post('se', '/sales/orders', order({ lines: [{ itemId: ids.fgToll, uomId: ids.tab, qty: '30000' }] }))).body;
    const held = await post('se', `/sales/orders/${heldO.id}/confirm`);
    expect(held.body.status).toBe('ON_CREDIT_HOLD');

    // QA withdraws the agreement (date cleared, countersigned).
    await signAgreement(null);
    expectError(await post('se', `/sales/quotations/${draftQ.id}/submit`), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await approve(pendingSub.approvalId, 'sm'), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expect((await get('se', `/sales/quotations/${pendingQ.id}`)).body.status).toBe('PENDING_APPROVAL');
    expectError(await post('se', `/sales/quotations/${approvedQ.id}/send`), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await post('se', `/sales/quotations/${sentQ.id}/accept`), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await post('se', `/sales/orders/${draftO.id}/confirm`), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expectError(await approve(held.body.approvalId, 'fm'), 422, 'QUALITY_AGREEMENT_REQUIRED');
    expect((await get('se', `/sales/orders/${heldO.id}`)).body.status).toBe('ON_CREDIT_HOLD');

    // Ending a deal is never blocked.
    expectOk(await post('se', `/sales/quotations/${sentQ.id}/lost`, { reason: 'No quality agreement' }));
    expectOk(await post('se', `/sales/orders/${heldO.id}/cancel`, { reason: 'No quality agreement' }));

    // Re-signed: the waiting quotation is approved.
    await signAgreement(TODAY);
    expectOk(await approve(pendingSub.approvalId, 'sm'));
  });
});

describe('owner 03-12 (0070): toll products are quoted per 1,000 units', () => {
  it('refuses a per-unit toll price, a per-1,000 own price, both or neither, and more than 3 decimals', async () => {
    await signAgreement(TODAY);
    expectError(await post('se', '/sales/quotations', quote({ lines: [tollLine({ pricePer1000: undefined, unitPrice: '5' })] })), 422, 'TOLL_PRICE_PER_1000_REQUIRED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tollLine({ itemId: ids.fgOwn })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tollLine({ unitPrice: '5' })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tollLine({ pricePer1000: undefined })] })), 400, 'VALIDATION_FAILED');
    expectError(await post('se', '/sales/quotations', quote({ lines: [tollLine({ pricePer1000: '5000.1234' })] })), 400, 'VALIDATION_FAILED');
    const ok = await post('se', '/sales/quotations', quote({ lines: [tollLine({ pricePer1000: '4999.995' })] }));
    expectOk(ok, 201);
    expect(ok.body.lines[0]).toMatchObject({ pricePer1000: '4999.995000', unitPrice: '4.999995', lineAmount: '5000.00' });
  });

  it('the database keeps unit price = price per 1,000 ÷ 1000 and refuses an order line not converted', async () => {
    await signAgreement(TODAY);
    const q = (await post('se', '/sales/quotations', quote())).body as Body;
    const lineId = ((q.lines as Body[])[0]!).id as string;
    // A toll line without its per-1,000 price, or with a unit price that is not that ÷ 1000.
    await expect(inTx('1', () => client.query('UPDATE sales.quotation_lines SET price_per_1000 = NULL WHERE id = $1', [lineId]))).rejects.toThrow(
      /TOLL_PRICE_PER_1000_REQUIRED/,
    );
    await expect(inTx('1', () => client.query('UPDATE sales.quotation_lines SET price_per_1000 = 6000 WHERE id = $1', [lineId]))).rejects.toThrow(
      /quotation_lines_price_per_1000_check/,
    );
    // An order line priced at the per-1,000 figure itself (the 1,000-fold mistake) is not the quotation price.
    const sub = await post('se', `/sales/quotations/${q.id as string}/submit`);
    expectOk(await approve(sub.body.approvalId, 'sm'));
    expectOk(await post('se', `/sales/quotations/${q.id as string}/send`));
    expectOk(await post('se', `/sales/quotations/${q.id as string}/accept`));
    const quotedLine = (await get('se', `/sales/quotations/${q.id as string}`)).body.lines[0].id as string;
    const o = await post('se', '/sales/orders', order({ quotationId: q.id, lines: [{ itemId: ids.fgToll, uomId: ids.tab, qty: '1000', quotationLineId: quotedLine }] }));
    expectOk(o, 201);
    await expect(inTx('1', async () => {
      await client.query('UPDATE sales.sales_order_lines SET unit_price = 5000, line_amount = 5000000 WHERE order_id = $1', [o.body.id]);
      await client.query('SELECT sales.assert_order_prices($1)', [o.body.id]);
    })).rejects.toThrow(/PRICE_MISMATCH/);
    expectOk(await post('se', `/sales/orders/${o.body.id as string}/confirm`));
  });
});

describe('the database refuses the shortcuts (0051)', () => {
  it('a contract line without an agreement, and a quotation submitted after the agreement was withdrawn', async () => {
    await signAgreement(TODAY);
    const q = (await post('se', '/sales/quotations', quote())).body as Body;
    await signAgreement(null);
    const lineId = ((q.lines as Body[])[0]!).id as string;
    // A contract line written to the DRAFT quotation.
    await expect(inTx('1', () => client.query('UPDATE sales.quotation_lines SET item_id = item_id WHERE id = $1', [lineId]))).rejects.toThrow(
      /QUALITY_AGREEMENT_REQUIRED/,
    );
    // Submitting it behind the service's back.
    await expect(
      inTx(userIds.se!, async () => {
        await history('sales.quotations', q.id as string, 'DRAFT', 'PENDING_APPROVAL', userIds.se);
        await client.query(`UPDATE sales.quotations SET status = 'PENDING_APPROVAL', submitted_by = $2, submitted_at = now() WHERE id = $1`, [q.id, userIds.se]);
      }),
    ).rejects.toThrow(/QUALITY_AGREEMENT_REQUIRED/);
  });
});
