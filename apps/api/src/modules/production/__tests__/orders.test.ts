// Production orders and the material requirement (M6 task 1; 0052): HTTP happy paths and every refusal; DB backstops
// with raw SQL. Done-when (build-plan M6): the API quantity is computed from an assay of 98.2 %.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { type Actor } from '../../../core/transition/transition';
import { createLot, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
const day = (n: number) => addDays(TODAY, n);
let seq = 0;

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'patch' | 'put', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const patch = (who: string, url: string, body: unknown) => call('patch', who, url, body);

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
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [table, id, from, to, actor]);

/** An ACTIVE item; qcRequired false = its lots are created APPROVED at receipt (0028). */
async function item(code: string, type: string, baseUom: string, qcRequired = false): Promise<string> {
  const id = await inTx(userIds.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, $2, $3, $4, 'DRAFT', $5) RETURNING id`,
      [code, type, ids.cat, baseUom, qcRequired],
    );
    await history('master.items', i, null, 'DRAFT', userIds.wm);
    return i;
  });
  await inTx(userIds.qam!, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', userIds.qam);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** A received lot (posted receipt) of `qty` base units; returns its lot number. */
async function receive(itemId: string, qty: string, opts: { assayPct?: string; waterPct?: string; expiry?: number; ownerCustomerId?: string } = {}): Promise<string> {
  const lotNo = `PL-${++seq}`;
  await withTransaction({ userId: actors.store!.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, actors.store!, {
      source: 'GRN',
      itemId,
      lotNo,
      unitCost: opts.ownerCustomerId ? '0' : '10',
      expiryDate: day(opts.expiry ?? 700),
      assayPct: opts.assayPct,
      waterPct: opts.waterPct,
      ownerCustomerId: opts.ownerCustomerId,
    });
    await postMovement(tx, actors.store!, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
  });
  return lotNo;
}

/** A formula drafted by the Production Manager, approved by the QA Manager. */
async function approvedFormula(productId: string, batchSize: string, lines: Body[]): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize, batchUomId: ids.tab });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines }));
  const sub = await post('pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await post('qam', `/core/approvals/${sub.body.approvalId}/approve`, { signature: { password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Formula checked' } }));
  return f.body.id as string;
}

async function product(fgItemId: string, customerId: string | null = null): Promise<string> {
  return inTx('1', () => one(`INSERT INTO master.products (item_id, customer_id) VALUES ($1, $2) RETURNING id`, [fgItemId, customerId]));
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['planner', ['PLANNER']],
    ['op', ['PRODUCTION_OPERATOR']],
    ['pdm', ['PRODUCTION_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `po_${name}`, roleCodes: roles });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds[name]!));
    actors[name] = { userId: userIds[name]!, companyId: '1', permissions: new Set(keys) };
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `po_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    for (const [key, code] of [['tab', 'TAB'], ['kg', 'KG'], ['g', 'G'], ['pcs', 'PCS']] as const) {
      ids[key] = await one(`INSERT INTO master.uoms (code, name) VALUES ($1, $1) RETURNING id`, [code]);
    }
    ids.cat = await one(`INSERT INTO master.item_categories (code, name) VALUES ('GEN', 'General') RETURNING id`);
    for (const code of ['TOLLCO', 'OTHERCO']) {
      ids[code] = await one(`INSERT INTO master.customers (code, name, ntn, is_toll_customer, status) VALUES ($1, $1, '1234567', true, 'ACTIVE') RETURNING id`, [code]);
      await history('master.customers', ids[code]!, null, 'ACTIVE');
    }
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('RMS', 'RM store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'A1', 'Bay A1') RETURNING id`, [wh]);
    await client.query(`INSERT INTO master.uom_conversions (from_uom_id, to_uom_id, factor) VALUES ($1, $2, 1000)`, [ids.kg, ids.g]);
  });
  ids.fg = await item('FG-PCM', 'FG', ids.tab!);
  ids.fgDried = await item('FG-DRY', 'FG', ids.tab!);
  ids.fgNone = await item('FG-NOFORMULA', 'FG', ids.tab!);
  ids.fgToll = await item('FG-TOLL', 'FG', ids.tab!);
  ids.api = await item('API-PCM', 'API', ids.kg!);
  ids.apiDry = await item('API-DRY', 'API', ids.kg!);
  ids.starch = await item('EXC-STARCH', 'EXCIPIENT', ids.kg!);
  ids.blister = await item('PM-BLISTER', 'PM', ids.pcs!);
  ids.product = await product(ids.fg!);
  ids.productDried = await product(ids.fgDried!);
  ids.productNone = await product(ids.fgNone!);
  ids.productToll = await product(ids.fgToll!, ids.TOLLCO!);

  // FG-PCM: 100,000 tablets = 10 kg paracetamol (API, as is) + 50,000 g starch (filler) + 10,000 blisters.
  ids.formula = await approvedFormula(ids.product!, '100000', [
    { itemId: ids.api, qtyPerBatch: '10', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
    { itemId: ids.starch, qtyPerBatch: '50000', uomId: ids.g, isFiller: true },
    { itemId: ids.blister, qtyPerBatch: '10000', uomId: ids.pcs },
  ]);
  await approvedFormula(ids.productDried!, '100000', [
    { itemId: ids.apiDry, qtyPerBatch: '5', uomId: ids.kg, isApi: true, assayBasis: 'DRIED' },
    { itemId: ids.starch, qtyPerBatch: '20', uomId: ids.kg, isFiller: true },
  ]);
  await approvedFormula(ids.productToll!, '100000', [{ itemId: ids.starch, qtyPerBatch: '30', uomId: ids.kg }]);

  // Stock: paracetamol assay 98.2 % (CoA), starch, blisters; a later-expiring paracetamol lot at 99.0 %.
  ids.lotApi = await receive(ids.api!, '25', { assayPct: '98.2', expiry: 400 });
  ids.lotApi2 = await receive(ids.api!, '25', { assayPct: '99.0', expiry: 600 });
  ids.lotStarch = await receive(ids.starch!, '200');
  ids.lotBlister = await receive(ids.blister!, '50000');
  ids.lotDry = await receive(ids.apiDry!, '20', { assayPct: '99.5', waterPct: '2.0' });
}, 120_000);

afterAll(async () => {
  await client.end();
});

const newOrder = (over: Body = {}) => ({ productId: ids.product, plannedDate: day(3), ...over });

describe('production order (Planner, prod.order.manage)', () => {
  it('creates a PLANNED batch from the APPROVED formula: batch number AP{YY}-nnnn, theoretical quantities in base units', async () => {
    const res = await post('planner', '/prod/orders', newOrder({ notes: 'First batch' }));
    expectOk(res, 201);
    expect(res.body).toMatchObject({
      batchNo: expect.stringMatching(/^AP\d{2}-\d{4}$/),
      status: 'PLANNED',
      productCode: 'FG-PCM',
      formulaId: ids.formula,
      formulaVersion: 1,
      batchSize: '100000.0000',
      batchUomCode: 'TAB',
      customerId: null,
      createdBy: userIds.planner,
    });
    expect(res.body.materials.map((m: Body) => [m.itemCode, m.theoreticalQty, m.uomCode, m.isApi, m.isFiller])).toEqual([
      ['API-PCM', '10.0000', 'KG', true, false],
      ['EXC-STARCH', '50.0000', 'KG', false, true], // 50,000 g → 50 kg (the item's base unit)
      ['PM-BLISTER', '10000.0000', 'PCS', false, false],
    ]);
    const hist = await client.query(`SELECT from_status, to_status, actor_id::text FROM core.status_history WHERE entity_table = 'prod.production_orders' AND entity_id = $1`, [res.body.id]);
    expect(hist.rows).toEqual([{ from_status: null, to_status: 'PLANNED', actor_id: userIds.planner }]);
  });

  it('Done when: the API quantity is computed from the lot assay of 98.2 %; the filler gives up the excess', async () => {
    const o = await post('planner', '/prod/orders', newOrder());
    expectOk(o, 201);
    const req = await get('op', `/prod/orders/${o.body.id}/requirement`);
    expectOk(req);
    const [paracetamol, starch, blister] = req.body.materials as Body[];
    // 10 kg × 100 ÷ 98.2 = 10.18329… kg, rounded up: never short of active. FEFO: the 98.2 % lot expires first.
    expect(paracetamol).toMatchObject({ theoreticalQty: '10.0000', adjustedQty: '10.1833', shortQty: '0.0000', lots: [{ lotNo: ids.lotApi, qty: '10.1833', potencyPct: '98.2000' }] });
    expect(starch).toMatchObject({ isFiller: true, theoreticalQty: '50.0000', adjustedQty: '49.8167', lots: [{ lotNo: ids.lotStarch, qty: '49.8167' }] });
    expect(blister).toMatchObject({ adjustedQty: '10000.0000', shortQty: '0.0000' });
    expect(req.body.basis).toBe('PLAN');
  });

  it('scales by batch size; dried-basis API uses assay × (100 − water) ÷ 100', async () => {
    const half = await post('planner', '/prod/orders', newOrder({ batchSize: '50000' }));
    expectOk(half, 201);
    expect(half.body.materials.map((m: Body) => m.theoreticalQty)).toEqual(['5.0000', '25.0000', '5000.0000']);
    const dry = await post('planner', '/prod/orders', newOrder({ productId: ids.productDried }));
    expectOk(dry, 201);
    const req = await get('planner', `/prod/orders/${dry.body.id}/requirement`);
    // 5 × 100 ÷ 97.51 = 5.12768… → 5.1277; filler 20 − 0.1277 = 19.8723.
    expect((req.body.materials as Body[]).map((m) => [m.adjustedQty, (m.lots as Body[])[0]?.potencyPct ?? null])).toEqual([
      ['5.1277', '97.5100'],
      ['19.8723', null],
    ]);
  });

  it('a toll batch takes its customer from the product and uses that customer\'s stock first, never another customer\'s', async () => {
    const theirs = await receive(ids.starch!, '10', { ownerCustomerId: ids.TOLLCO, expiry: 900 });
    await receive(ids.starch!, '500', { ownerCustomerId: ids.OTHERCO, expiry: 100 });
    const o = await post('planner', '/prod/orders', newOrder({ productId: ids.productToll }));
    expectOk(o, 201);
    expect(o.body).toMatchObject({ customerId: ids.TOLLCO, customerName: 'TOLLCO' });
    const req = await get('planner', `/prod/orders/${o.body.id}/requirement`);
    expect(((req.body.materials as Body[])[0]!.lots as Body[]).map((l) => [l.lotNo, l.qty])).toEqual([
      [theirs, '10.0000'],
      [ids.lotStarch, '20.0000'],
    ]);
  });

  it('changes a PLANNED batch (size, date, notes) and re-computes its materials', async () => {
    const o = await post('planner', '/prod/orders', newOrder());
    const res = await patch('planner', `/prod/orders/${o.body.id}`, { batchSize: '200000', plannedDate: day(5), notes: 'Doubled' });
    expectOk(res);
    expect(res.body).toMatchObject({ batchSize: '200000.0000', plannedDate: day(5), notes: 'Doubled', batchNo: o.body.batchNo });
    expect(res.body.materials.map((m: Body) => m.theoreticalQty)).toEqual(['20.0000', '100.0000', '20000.0000']);
  });

  it('lists and filters batches', async () => {
    const res = await get('op', '/prod/orders?status=PLANNED&productId=' + ids.productDried);
    expectOk(res);
    expect(res.body.total).toBe(1);
    expect(res.body.items[0].productCode).toBe('FG-DRY');
  });
});

describe('refusals', () => {
  it('needs prod.order.manage: an Operator or a Production Manager cannot plan a batch', async () => {
    expectError(await post('op', '/prod/orders', newOrder()), 403, 'FORBIDDEN');
    expectError(await post('pdm', '/prod/orders', newOrder()), 403, 'FORBIDDEN');
  });

  it('FORMULA_NOT_APPROVED without an APPROVED formula; PRODUCT_NOT_ACTIVE for an inactive product; past dates refused', async () => {
    expectError(await post('planner', '/prod/orders', newOrder({ productId: ids.productNone })), 422, 'FORMULA_NOT_APPROVED');
    expectError(await post('planner', '/prod/orders', newOrder({ plannedDate: day(-1) })), 400, 'VALIDATION_FAILED');
    expectError(await post('planner', '/prod/orders', newOrder({ batchSize: '0' })), 400, 'VALIDATION_FAILED');
    expectError(await post('planner', '/prod/orders', newOrder({ productId: '999999' })), 404, 'NOT_FOUND');
    const fg = await item('FG-OFF', 'FG', ids.tab!);
    const p = await product(fg);
    await inTx('1', () => client.query(`UPDATE master.products SET is_active = false WHERE id = $1`, [p]));
    expectError(await post('planner', '/prod/orders', newOrder({ productId: p })), 422, 'PRODUCT_NOT_ACTIVE');
  });

  it('an API lot without an assay is not used: it is reported and the line shows what is short', async () => {
    const fg = await item('FG-NOASSAY', 'FG', ids.tab!);
    const apiX = await item('API-NOASSAY', 'API', ids.kg!);
    const p = await product(fg);
    await approvedFormula(p, '1000', [
      { itemId: apiX, qtyPerBatch: '2', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: ids.starch, qtyPerBatch: '8', uomId: ids.kg, isFiller: true },
    ]);
    const lotNo = await receive(apiX, '10');
    const o = await post('planner', '/prod/orders', newOrder({ productId: p }));
    const req = await get('planner', `/prod/orders/${o.body.id}/requirement`);
    expect((req.body.materials as Body[])[0]).toMatchObject({ adjustedQty: '0.0000', shortQty: '2.0000', lotsWithoutAssay: [lotNo], lots: [] });
  });

  it('DB: a batch only takes its product\'s APPROVED formula and toll customer; materials copy their formula lines', async () => {
    const o = await post('planner', '/prod/orders', newOrder());
    await expect(
      inTx(userIds.planner!, () => client.query(`UPDATE prod.production_orders SET customer_id = $2 WHERE id = $1`, [o.body.id, ids.TOLLCO])),
    ).rejects.toThrow(/toll customer/);
    await expect(
      inTx(userIds.planner!, () => client.query(`UPDATE prod.production_order_materials SET is_api = false, assay_basis = NULL WHERE order_id = $1 AND line_no = 1`, [o.body.id])),
    ).rejects.toThrow(/copy its formula line/);
    await expect(
      inTx(userIds.planner!, async () => {
        const id = await one(
          `INSERT INTO prod.production_orders (batch_no, product_id, formula_id, batch_size, batch_uom_id, planned_date, status) VALUES ('X-1', $1, $2, 1, $3, $4, 'PLANNED') RETURNING id`,
          [ids.productNone, ids.formula, ids.tab, TODAY],
        );
        return id;
      }),
    ).rejects.toThrow(/not this product's/);
    await expect(inTx(userIds.planner!, () => client.query(`DELETE FROM prod.production_orders WHERE id = $1`, [o.body.id]))).rejects.toThrow();
  });
});
