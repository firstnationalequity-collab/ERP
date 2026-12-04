// Production orders and the material requirement (M6 task 1; 0052): HTTP happy paths and every refusal; DB backstops
// with raw SQL. Done-when (build-plan M6): the API quantity is computed from an assay of 98.2 %.
// Also task 3 (issues, 0055), task 4 (stages, line clearance, resource hours, 0056) and extra issues (core enhancement 2, 0075).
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
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { moveLotForTest } from '../../../test/lot-fixtures';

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

/** Routing used by the batches of this file (0056): a batch is released only with stages. */
const ROUTING: Body[] = [
  { name: 'Granulation', lineClearanceRequired: true, ipcRequired: false },
  { name: 'Compression', lineClearanceRequired: true, ipcRequired: true },
  { name: 'Packing', lineClearanceRequired: false, ipcRequired: false },
];

/** A formula drafted by the Production Manager, approved by the QA Manager. */
async function approvedFormula(productId: string, batchSize: string, lines: Body[], stages: Body[] = ROUTING): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize, batchUomId: ids.tab, yieldMinPct: '98', yieldMaxPct: '101' });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines }));
  if (stages.length > 0) expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/stages`, { stages }));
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
    ['storesign', ['STOREKEEPER', 'PRODUCTION_OPERATOR']],
    ['sup', ['PRODUCTION_SUPERVISOR']],
    ['ipqa', ['QA_OFFICER']],
    ['opqa', ['PRODUCTION_OPERATOR', 'QA_OFFICER']],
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
    ids.cat = await one(mappedCategorySql('GEN', 'General'));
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
  // Toll product (owner 2026-12-01): starch supplied by the customer, blisters by Albert.
  await approvedFormula(ids.productToll!, '100000', [
    { itemId: ids.starch, qtyPerBatch: '30', uomId: ids.kg, suppliedBy: 'CUSTOMER' },
    { itemId: ids.blister, qtyPerBatch: '1000', uomId: ids.pcs, suppliedBy: 'ALBERT' },
  ]);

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

  it('toll batch (owner 2026-12-01): a CUSTOMER line uses only that customer\'s lots, an ALBERT line only Albert\'s; never mixed', async () => {
    const theirs = await receive(ids.starch!, '10', { ownerCustomerId: ids.TOLLCO, expiry: 900 });
    await receive(ids.starch!, '500', { ownerCustomerId: ids.OTHERCO, expiry: 100 });
    await receive(ids.blister!, '5000', { ownerCustomerId: ids.TOLLCO, expiry: 100 });
    const o = await post('planner', '/prod/orders', newOrder({ productId: ids.productToll }));
    expectOk(o, 201);
    expect(o.body).toMatchObject({ customerId: ids.TOLLCO, customerName: 'TOLLCO' });
    expect(o.body.materials.map((m: Body) => m.suppliedBy)).toEqual(['CUSTOMER', 'ALBERT']);
    ids.tollOrder = o.body.id;
    const req = await get('planner', `/prod/orders/${o.body.id}/requirement`);
    const [starch, blister] = req.body.materials as Body[];
    // Starch: only TOLLCO's 10 kg (not Albert's 200 kg, not OTHERCO's), 20 kg short.
    expect([(starch!.lots as Body[]).map((l) => [l.lotNo, l.qty]), starch!.shortQty]).toEqual([[[theirs, '10.0000']], '20.0000']);
    // Blisters: Albert's lot only, although TOLLCO's blister lot expires first.
    expect((blister!.lots as Body[]).map((l) => l.lotNo)).toEqual([ids.lotBlister]);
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

// ---------------------------------------------------------------- toll suppliers on the formula (owner 2026-12-01; 0053)

describe('toll formulas: every line says who supplies it (owner 2026-12-01)', () => {
  it('TOLL_SUPPLIER_REQUIRED on a toll product line without a supplier; an own product line may not name one', async () => {
    const f = await post('pdm', '/master/formulas', { productId: ids.productToll, batchSize: '100000', batchUomId: ids.tab });
    expectOk(f, 201);
    ids.tollDraft = f.body.id;
    expect(f.body.productCustomerId).toBe(ids.TOLLCO);
    expectError(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines: [{ itemId: ids.starch, qtyPerBatch: '30', uomId: ids.kg }] }), 422, 'TOLL_SUPPLIER_REQUIRED');
    const own = await post('pdm', '/master/formulas', { productId: ids.productDried, batchSize: '100000', batchUomId: ids.tab });
    expectError(
      await call('put', 'pdm', `/master/formulas/${own.body.id}/lines`, { lines: [{ itemId: ids.starch, qtyPerBatch: '30', uomId: ids.kg, suppliedBy: 'ALBERT' }] }),
      400,
      'VALIDATION_FAILED',
    );
  });

  it('DB: a toll formula with a line that names no supplier does not leave DRAFT', async () => {
    expectOk(await call('put', 'pdm', `/master/formulas/${ids.tollDraft}/lines`, { lines: [{ itemId: ids.starch, qtyPerBatch: '30', uomId: ids.kg, suppliedBy: 'CUSTOMER' }] }));
    await inTx(userIds.pdm!, () => client.query(`UPDATE master.master_formula_lines SET supplied_by = NULL WHERE formula_id = $1`, [ids.tollDraft]));
    expectError(await post('pdm', `/master/formulas/${ids.tollDraft}/submit`), 422, 'TOLL_SUPPLIER_REQUIRED');
  });
});

// ---------------------------------------------------------------- release (M6 task 2; 0054)

describe('release check and reservation (PLANNED → RELEASED)', () => {
  const reservations = async (orderId: string) =>
    (
      await client.query<{ lot_no: string; qty: string }>(
        `SELECT l.lot_no, r.qty::text FROM inv.stock_reservations r JOIN inv.lots l ON l.id = r.lot_id
          WHERE r.ref_doc_type = 'PROD_ORDER' AND r.ref_doc_id = $1 ORDER BY r.id`,
        [orderId],
      )
    ).rows.map((r) => [r.lot_no, r.qty]);

  it('Done when: release is blocked while a material is held only in a lot that is not approved', async () => {
    const fg = await item('FG-QUAR', 'FG', ids.tab!);
    ids.apiQc = await item('API-QC', 'API', ids.kg!, true); // QC required: its lots start in QUARANTINE
    ids.productQuar = await product(fg);
    await approvedFormula(ids.productQuar, '1000', [
      { itemId: ids.apiQc, qtyPerBatch: '2', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: ids.starch, qtyPerBatch: '8', uomId: ids.kg, isFiller: true },
    ]);
    const quarantined = await receive(ids.apiQc, '50', { assayPct: '99.0' });
    const o = await post('planner', '/prod/orders', newOrder({ productId: ids.productQuar }));
    ids.quarOrder = o.body.id;
    const check = await get('op', `/prod/orders/${o.body.id}/release-check`);
    expectOk(check);
    expect(check.body.canRelease).toBe(false);
    expect(check.body.problems).toEqual([
      { code: 'MATERIAL_NOT_AVAILABLE', lineNo: 1, message: expect.stringContaining(`${quarantined} QUARANTINE 50.0000`) },
    ]);
    expect(check.body.materials[0].unusableLots).toEqual([{ lotNo: quarantined, status: 'QUARANTINE', qty: '50.0000' }]);
    const res = await post('planner', `/prod/orders/${o.body.id}/release`);
    expectError(res, 422, 'MATERIAL_NOT_AVAILABLE');
    expect(res.body.error.details.problems).toHaveLength(1);
    expect((await get('planner', `/prod/orders/${o.body.id}`)).body.status).toBe('PLANNED');
    expect(await reservations(o.body.id)).toEqual([]);
  });

  it('releases: stores the potency-adjusted lot plan and reserves it, in one transaction; RELEASED with who and when', async () => {
    const o = await post('planner', '/prod/orders', newOrder());
    const check = await get('planner', `/prod/orders/${o.body.id}/release-check`);
    expect([check.body.canRelease, check.body.problems]).toEqual([true, []]);
    const res = await post('planner', `/prod/orders/${o.body.id}/release`);
    expectOk(res);
    expect(res.body).toMatchObject({ status: 'RELEASED', releasedBy: userIds.planner, releasedAt: expect.any(String) });
    expect(res.body.materials.map((m: Body) => m.adjustedQty)).toEqual(['10.1833', '49.8167', '10000.0000']);
    expect(await reservations(o.body.id)).toEqual([
      [ids.lotApi, '10.1833'],
      [ids.lotStarch, '49.8167'],
      [ids.lotBlister, '10000.0000'],
    ]);
    const req = await get('op', `/prod/orders/${o.body.id}/requirement`);
    expect(req.body.basis).toBe('RESERVED');
    expect((req.body.materials as Body[])[0]).toMatchObject({ adjustedQty: '10.1833', lots: [{ lotNo: ids.lotApi, qty: '10.1833', potencyPct: '98.2000' }] });
    const hist = await client.query(`SELECT to_status FROM core.status_history WHERE entity_table = 'prod.production_orders' AND entity_id = $1 ORDER BY id`, [o.body.id]);
    expect(hist.rows.map((h) => h.to_status)).toEqual(['PLANNED', 'RELEASED']);
    ids.released = o.body.id;
  });

  it('a reserved lot is no longer free: the next batch plans the rest of it, then the next lot (FEFO)', async () => {
    const o = await post('planner', '/prod/orders', newOrder({ batchSize: '200000' }));
    const req = await get('planner', `/prod/orders/${o.body.id}/requirement`);
    // 25 − 10.1833 = 14.8167 kg left of the 98.2 % lot (14.5500 kg active); the 99.0 % lot gives the other 5.4500 kg active.
    expect(((req.body.materials as Body[])[0]!.lots as Body[]).map((l) => [l.lotNo, l.qty])).toEqual([
      [ids.lotApi, '14.8167'],
      [ids.lotApi2, '5.5051'],
    ]);
  });

  it("toll: a CUSTOMER line short of the customer's stock blocks release with TOLL_MATERIAL_SHORT, although Albert has stock", async () => {
    const check = await get('planner', `/prod/orders/${ids.tollOrder}/release-check`);
    expect(check.body.problems.map((p: Body) => [p.code, p.lineNo])).toEqual([['TOLL_MATERIAL_SHORT', 1]]);
    expectError(await post('planner', `/prod/orders/${ids.tollOrder}/release`), 422, 'TOLL_MATERIAL_SHORT');
    // The customer delivers the rest: the batch is released; the ALBERT line reserved Albert's blisters.
    const more = await receive(ids.starch!, '25', { ownerCustomerId: ids.TOLLCO });
    expectOk(await post('planner', `/prod/orders/${ids.tollOrder}/release`));
    const rows = await reservations(ids.tollOrder!);
    // FEFO within the customer's lots: the new delivery expires first (700 days), then their earlier lot (900 days).
    expect(rows.map((r) => r[0])).toEqual([more, expect.any(String), ids.lotBlister]);
  });

  it('FORMULA_NOT_APPROVED when a newer formula version was approved after the batch was planned', async () => {
    const fg = await item('FG-OBS', 'FG', ids.tab!);
    const p = await product(fg);
    await approvedFormula(p, '1000', [{ itemId: ids.starch, qtyPerBatch: '1', uomId: ids.kg }]);
    const o = await post('planner', '/prod/orders', newOrder({ productId: p }));
    await approvedFormula(p, '1000', [{ itemId: ids.starch, qtyPerBatch: '2', uomId: ids.kg }]); // v1 → OBSOLETE
    expectError(await post('planner', `/prod/orders/${o.body.id}/release`), 422, 'FORMULA_NOT_APPROVED');
    // Changing the PLANNED batch moves it to the APPROVED version; then it is released.
    expectOk(await patch('planner', `/prod/orders/${o.body.id}`, { plannedDate: day(4) }));
    expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
  });

  it('refusals: Operator cannot release (403); a released batch is not released or changed again (409)', async () => {
    const o = await post('planner', '/prod/orders', newOrder({ batchSize: '1000' }));
    expectError(await post('op', `/prod/orders/${o.body.id}/release`), 403, 'FORBIDDEN');
    expectError(await post('pdm', `/prod/orders/${o.body.id}/release`), 403, 'FORBIDDEN');
    expectError(await post('planner', `/prod/orders/${ids.released}/release`), 409, 'INVALID_TRANSITION');
    expectError(await patch('planner', `/prod/orders/${ids.released}`, { plannedDate: day(9) }), 409, 'INVALID_TRANSITION');
    expectError(await get('planner', `/prod/orders/${ids.released}/release-check`), 409, 'INVALID_TRANSITION');
  });

  it('cancel: a PLANNED batch (Planner), or a RELEASED one with nothing issued (Production Manager only, owner 2026-12-01; reservations released)', async () => {
    expectError(await post('pdm', `/prod/orders/${ids.released}/cancel`, {}), 400, 'VALIDATION_FAILED');
    // The Planner may not cancel a RELEASED batch; the Operator may cancel nothing.
    expectError(await post('planner', `/prod/orders/${ids.released}/cancel`, { reason: 'Line breakdown' }), 403, 'FORBIDDEN');
    expectError(await post('op', `/prod/orders/${ids.quarOrder}/cancel`, { reason: 'Not mine' }), 403, 'FORBIDDEN');
    expect(await reservations(ids.released!)).not.toEqual([]);
    const res = await post('pdm', `/prod/orders/${ids.released}/cancel`, { reason: 'Line breakdown' });
    expectOk(res);
    expect(res.body.status).toBe('CANCELLED');
    expect((await reservations(ids.released!)).every((r) => r[1] === '0.0000')).toBe(true);
    expectOk(await post('planner', `/prod/orders/${ids.quarOrder}/cancel`, { reason: 'Material not approved in time' }));
    expectError(await post('planner', `/prod/orders/${ids.quarOrder}/cancel`, { reason: 'Again' }), 409, 'INVALID_TRANSITION');
  });

  it('DB: no release without a complete lot plan; the plan takes only APPROVED lots of the right owner', async () => {
    const o = await post('planner', '/prod/orders', newOrder({ batchSize: '1000' }));
    await expect(
      inTx(userIds.planner!, async () => {
        await history('prod.production_orders', o.body.id, 'PLANNED', 'RELEASED', userIds.planner);
        await client.query(`UPDATE prod.production_orders SET status = 'RELEASED', released_by = $2, released_at = now() WHERE id = $1`, [o.body.id, userIds.planner]);
      }),
    ).rejects.toThrow(/MATERIAL_NOT_AVAILABLE/);
    const materials = (await get('planner', `/prod/orders/${o.body.id}`)).body.materials as Body[];
    const lotIdOf = async (lotNo: string) => (await client.query<{ id: string }>(`SELECT id FROM inv.lots WHERE lot_no = $1`, [lotNo])).rows[0]!.id;
    const plan = (orderId: string, materialId: unknown, lot: string, potency: string | null) =>
      inTx(userIds.planner!, () =>
        client.query(`INSERT INTO prod.production_order_lots (order_id, material_id, lot_id, planned_qty, potency_pct) VALUES ($1, $2, $3, 1, $4)`, [
          orderId,
          materialId,
          lot,
          potency,
        ]),
      );
    const quarantined = (await client.query<{ id: string }>(`SELECT id FROM inv.lots WHERE item_id = $1`, [ids.apiQc])).rows[0]!.id;
    const quarBatch = await post('planner', '/prod/orders', newOrder({ productId: ids.productQuar }));
    await expect(plan(quarBatch.body.id, quarBatch.body.materials[0].id, quarantined, '99')).rejects.toThrow(/LOT_NOT_APPROVED/);
    const customerStarch = (await client.query<{ id: string }>(`SELECT id FROM inv.lots WHERE item_id = $1 AND owner_customer_id = $2 LIMIT 1`, [ids.starch, ids.TOLLCO])).rows[0]!.id;
    await expect(plan(o.body.id, materials[1]!.id, customerStarch, null)).rejects.toThrow(/customer stock/);
    await expect(plan(o.body.id, materials[0]!.id, await lotIdOf(ids.lotStarch!), '99')).rejects.toThrow(/not of the material line's item/);
  });
});

// ---------------------------------------------------------------- issue by scan, dispensing checker, returns (M6 task 3; 0055)

describe('issue by scan with a dispensing checker; returns from the floor', () => {
  const sign = (meaning: string, reason = 'Weighed on balance B-02') => ({ password: TEST_PASSWORD, meaning, reason });
  const issue = (who: string, orderId: string, barcode: string, qty: string, meaning = 'PERFORMED') =>
    post(who, `/prod/orders/${orderId}/issues`, { barcode, qty, signature: sign(meaning) });
  const planOf = async (orderId: string) =>
    (
      await client.query<{ lot_no: string; planned: string; issued: string }>(
        `SELECT l.lot_no, p.planned_qty::text AS planned, p.issued_qty::text AS issued FROM prod.production_order_lots p JOIN inv.lots l ON l.id = p.lot_id
          WHERE p.order_id = $1 ORDER BY p.id`,
        [orderId],
      )
    ).rows.map((r) => [r.lot_no, r.planned, r.issued]);
  const journal = async (orderId: string) =>
    (
      await client.query<{ event: string; role: string; debit: string; credit: string }>(
        `SELECT e.event, a.code AS role, l.debit::text, l.credit::text FROM fin.journal_lines l
           JOIN fin.journal_entries e ON e.id = l.entry_id JOIN fin.accounts a ON a.id = l.account_id
          WHERE l.production_order_id = $1 ORDER BY l.id`,
        [orderId],
      )
    ).rows;

  beforeAll(async () => {
    // A batch of 4 kg API (100 %) + 6 kg filler; API in two lots: 3 kg expiring first, then 10 kg.
    const fg = await item('FG-ISS', 'FG', ids.tab!);
    ids.apiIss = await item('API-ISS', 'API', ids.kg!);
    ids.excIss = await item('EXC-ISS', 'EXCIPIENT', ids.kg!);
    const p = await product(fg);
    await approvedFormula(p, '1000', [
      { itemId: ids.apiIss, qtyPerBatch: '4', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: ids.excIss, qtyPerBatch: '6', uomId: ids.kg, isFiller: true },
    ]);
    ids.issLot1 = await receive(ids.apiIss, '3', { assayPct: '100', expiry: 300 });
    ids.issLot2 = await receive(ids.apiIss, '10', { assayPct: '100', expiry: 600 });
    ids.issExc = await receive(ids.excIss, '20');
    const o = await post('planner', '/prod/orders', newOrder({ productId: p, batchSize: '1000' }));
    expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
    ids.issOrder = o.body.id;
    expect(await planOf(o.body.id)).toEqual([
      [ids.issLot1, '3.0000', '0.0000'],
      [ids.issLot2, '1.0000', '0.0000'],
      [ids.issExc, '6.0000', '0.0000'],
    ]);
  });

  it('refuses a lot not in the plan, a later lot before an earlier one (FEFO), more than planned, the wrong meaning, and other roles', async () => {
    expectError(await issue('store', ids.issOrder!, ids.lotStarch!, '1'), 422, 'LOT_NOT_IN_PLAN');
    const fefo = await issue('store', ids.issOrder!, ids.issLot2!, '1');
    expectError(fefo, 422, 'FEFO_VIOLATION');
    expect(fefo.body.error.details.issueFirst).toBe(ids.issLot1);
    expectError(await issue('store', ids.issOrder!, ids.issLot1!, '3.5'), 422, 'ISSUE_EXCEEDS_PLAN');
    expectError(await issue('store', ids.issOrder!, ids.issLot1!, '1', 'APPROVED'), 400, 'VALIDATION_FAILED');
    expectError(await issue('op', ids.issOrder!, ids.issLot1!, '1'), 403, 'FORBIDDEN');
    expectError(await issue('planner', ids.issOrder!, ids.issLot1!, '1'), 403, 'FORBIDDEN');
    expect((await get('planner', `/prod/orders/${ids.issOrder}`)).body.status).toBe('RELEASED');
  });

  it('issues by scan: ISSUE consumes the reservation, posts Dr WIP (the batch) / Cr inventory, and the first issue starts the batch', async () => {
    const res = await issue('store', ids.issOrder!, ids.issLot1!.toLowerCase(), '3');
    expectOk(res, 201);
    expect(res.body).toMatchObject({ kind: 'ISSUE', status: 'ISSUED', lotNo: ids.issLot1, qty: '3.0000', doneBy: userIds.store, verifiedBy: null });
    ids.issue1 = res.body.id;
    expect((await get('planner', `/prod/orders/${ids.issOrder}`)).body.status).toBe('IN_PROCESS');
    const hist = await client.query(`SELECT to_status, actor_id::text FROM core.status_history WHERE entity_table = 'prod.production_orders' AND entity_id = $1 ORDER BY id`, [ids.issOrder]);
    expect(hist.rows.at(-1)).toEqual({ to_status: 'IN_PROCESS', actor_id: '1' }); // the system starts the batch
    expect((await planOf(ids.issOrder!))[0]).toEqual([ids.issLot1, '3.0000', '3.0000']);
    const reserved = await client.query(`SELECT r.qty::text FROM inv.stock_reservations r JOIN inv.lots l ON l.id = r.lot_id WHERE l.lot_no = $1 AND r.ref_doc_id = $2`, [ids.issLot1, ids.issOrder]);
    expect(reserved.rows[0].qty).toBe('0.0000');
    // 3 kg × 10.00 = 30.00 to the batch's WIP.
    const lines = await journal(ids.issOrder!);
    expect(lines.map((l) => [l.event, l.debit, l.credit])).toEqual([
      ['MATERIAL_ISSUE', '30.00', '0.00'],
    ]);
    // The doer's e-signature (PERFORMED) is on the issue.
    const sig = await client.query(`SELECT s.meaning FROM prod.material_issues i JOIN core.e_signatures s ON s.id = i.doer_esign_id WHERE i.id = $1`, [ids.issue1]);
    expect(sig.rows[0].meaning).toBe('PERFORMED');
    // Now the next lot of the line may be issued (FEFO satisfied).
    expectOk(await issue('storesign', ids.issOrder!, ids.issLot2!, '1'), 201);
  });

  it('checker: a different user verifies with an e-signature; the doer never verifies their own dispensing', async () => {
    const own = (await get('op', `/prod/orders/${ids.issOrder}/issues`)).body.find((i: Body) => i.doneBy === userIds.storesign);
    expectError(await post('storesign', `/prod/orders/${ids.issOrder}/issues/${own.id}/verify`, { signature: sign('REVIEWED', 'Checked weight') }), 403, 'SEGREGATION_OF_DUTIES');
    expectError(await post('store', `/prod/orders/${ids.issOrder}/issues/${ids.issue1}/verify`, { signature: sign('REVIEWED') }), 403, 'FORBIDDEN');
    expectError(await post('op', `/prod/orders/${ids.issOrder}/issues/${ids.issue1}/verify`, { signature: sign('APPROVED') }), 400, 'VALIDATION_FAILED');
    const ok = await post('op', `/prod/orders/${ids.issOrder}/issues/${ids.issue1}/verify`, { signature: sign('REVIEWED', 'Checked weight 3.000 kg') });
    expectOk(ok);
    expect(ok.body).toMatchObject({ status: 'VERIFIED', verifiedBy: userIds.op, verifiedAt: expect.any(String) });
    expectError(await post('op', `/prod/orders/${ids.issOrder}/issues/${ids.issue1}/verify`, { signature: sign('REVIEWED') }), 409, 'INVALID_TRANSITION');
    await expect(
      inTx(userIds.storesign!, () => client.query(`UPDATE prod.material_issues SET verified_by = created_by, verified_at = now(), verify_esign_id = doer_esign_id WHERE id = $1`, [own.id])),
    ).rejects.toThrow(/SEGREGATION_OF_DUTIES|verified_by/);
  });

  it('returns unused material of an issued lot (Dr inventory / Cr WIP), up to what was issued, with a reason', async () => {
    const back = { barcode: ids.issLot1, qty: '0.5', locationId: ids.loc, reason: 'Excess after weighing' };
    expectError(await post('store', `/prod/orders/${ids.issOrder}/returns`, { ...back, qty: '3.5' }), 422, 'ISSUE_EXCEEDS_PLAN');
    expectError(await post('store', `/prod/orders/${ids.issOrder}/returns`, { ...back, barcode: ids.issExc }), 422, 'ISSUE_EXCEEDS_PLAN');
    expectError(await post('store', `/prod/orders/${ids.issOrder}/returns`, { ...back, barcode: ids.lotStarch }), 422, 'LOT_NOT_IN_PLAN');
    expectError(await post('store', `/prod/orders/${ids.issOrder}/returns`, { ...back, reason: undefined }), 400, 'VALIDATION_FAILED');
    const res = await post('store', `/prod/orders/${ids.issOrder}/returns`, back);
    expectOk(res, 201);
    expect(res.body).toMatchObject({ kind: 'RETURN', status: 'RETURNED', qty: '0.5000', reason: 'Excess after weighing' });
    expect((await planOf(ids.issOrder!))[0]).toEqual([ids.issLot1, '3.0000', '2.5000']);
    expect((await journal(ids.issOrder!)).at(-1)).toMatchObject({ event: 'MATERIAL_RETURN', debit: '0.00', credit: '5.00' });
    // Material is returned only from an IN_PROCESS batch.
    const planned = await post('planner', '/prod/orders', newOrder({ batchSize: '1000' }));
    expectError(await post('store', `/prod/orders/${planned.body.id}/returns`, back), 409, 'INVALID_TRANSITION');
  });

  it('an IN_PROCESS batch is not cancelled; DB: issued quantities change only through issues and returns, never above the plan', async () => {
    expectError(await post('pdm', `/prod/orders/${ids.issOrder}/cancel`, { reason: 'Stop' }), 409, 'INVALID_TRANSITION');
    await expect(
      inTx(userIds.store!, () => client.query(`UPDATE prod.production_order_lots SET issued_qty = 0 WHERE order_id = $1`, [ids.issOrder])),
    ).rejects.toThrow(/changes only through its issues and returns/);
    await expect(inTx(userIds.store!, () => client.query(`DELETE FROM prod.material_issues WHERE id = $1`, [ids.issue1]))).rejects.toThrow();
    await expect(inTx(userIds.store!, () => client.query(`UPDATE prod.material_issues SET qty = 1 WHERE id = $1`, [ids.issue1]))).rejects.toThrow(/never changed/);
  });
});

// ---------------------------------------------------------------- extra issue beyond the lot plan (core enhancement 2; 0075)

describe('extra issue beyond the lot plan (owner 03-12-2026; 0075)', () => {
  const sign = (meaning: string, reason = 'Weighed on balance B-02') => ({ password: TEST_PASSWORD, meaning, reason });
  const pm = (over: Body = {}) => ({ username: 'po_pdm', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Spillage at granulation', ...over });
  const body = (barcode: string, qty: string, over: Body = {}) => ({
    materialId: ids.xApiLine, barcode, qty, reason: 'Spillage at granulation', signature: sign('PERFORMED'), authorization: pm(), ...over,
  });
  const extra = (who: string, b: Body, orderId = ids.xOrder!) => post(who, `/prod/orders/${orderId}/extra-issues`, b);

  beforeAll(async () => {
    // 2 kg API (100 %) + 8 kg filler; API lots: 2 kg expiring first (planned), then 5 kg and 5 kg later.
    const fg = await item('FG-XTR', 'FG', ids.tab!);
    ids.xApi = await item('API-XTR', 'API', ids.kg!);
    ids.xExc = await item('EXC-XTR', 'EXCIPIENT', ids.kg!);
    const p = await product(fg);
    await approvedFormula(p, '1000', [
      { itemId: ids.xApi, qtyPerBatch: '2', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: ids.xExc, qtyPerBatch: '8', uomId: ids.kg, isFiller: true },
    ]);
    ids.xLot1 = await receive(ids.xApi, '2', { assayPct: '100', expiry: 300 });
    ids.xLot2 = await receive(ids.xApi, '5', { assayPct: '100', expiry: 500 });
    ids.xLot3 = await receive(ids.xApi, '5', { assayPct: '100', expiry: 650 });
    ids.xLotExc = await receive(ids.xExc, '20');
    const o = await post('planner', '/prod/orders', newOrder({ productId: p, batchSize: '1000' }));
    expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
    ids.xOrder = o.body.id;
    ids.xApiLine = o.body.materials.find((m: Body) => m.itemId === ids.xApi).id;
    userIds.fm = await createTestUser({ username: 'po_fm', roleCodes: ['FINANCE_MANAGER'] });
    tokens.fm = (await request(app).post('/api/v1/core/auth/login').send({ username: 'po_fm', password: TEST_PASSWORD })).body.accessToken;
    await createTestUser({ username: 'po_qcx', roleCodes: ['QC_ANALYST'] });
    tokens.qcx = (await request(app).post('/api/v1/core/auth/login').send({ username: 'po_qcx', password: TEST_PASSWORD })).body.accessToken;
  });

  it('PLAN_NOT_EXHAUSTED while the line still has planned material; the batch must be RELEASED or IN_PROCESS', async () => {
    const res = await extra('store', body(ids.xLot2!, '1'));
    expectError(res, 422, 'PLAN_NOT_EXHAUSTED');
    expect(res.body.error.details.left).toEqual([{ lotId: expect.any(String), qty: '2.0000' }]);
    const planned = await post('planner', '/prod/orders', newOrder({ batchSize: '1000' }));
    expectError(await extra('store', body(ids.xLot2!, '1', { materialId: planned.body.materials[0].id }), planned.body.id), 409, 'INVALID_TRANSITION');
    // Plan the line's material: the planned 2 kg is issued normally.
    expectOk(await post('store', `/prod/orders/${ids.xOrder}/issues`, { barcode: ids.xLot1, qty: '2', signature: sign('PERFORMED') }), 201);
  });

  it('refuses the wrong meanings, a witness without prod.extra_issue.approve, self-authorisation, other roles, FEFO, another item and too much', async () => {
    expectError(await extra('store', body(ids.xLot2!, '1', { signature: sign('APPROVED') })), 400, 'VALIDATION_FAILED');
    expectError(await extra('store', body(ids.xLot2!, '1', { authorization: pm({ meaning: 'REVIEWED' }) })), 400, 'VALIDATION_FAILED');
    expectError(await extra('store', body(ids.xLot2!, '0.1', { authorization: pm({ username: 'po_sup' }) })), 403, 'FORBIDDEN');
    expectError(await extra('store', body(ids.xLot2!, '0.1', { authorization: pm({ username: 'po_store' }) })), 403, 'SEGREGATION_OF_DUTIES');
    expectError(await extra('store', body(ids.xLot2!, '0.1', { authorization: pm({ password: 'wrong-password-1' }) })), 403, 'ESIGN_FAILED');
    expectError(await extra('op', body(ids.xLot2!, '1')), 403, 'FORBIDDEN');
    expectError(await extra('pdm', body(ids.xLot2!, '1')), 403, 'FORBIDDEN');
    const fefo = await extra('store', body(ids.xLot3!, '1'));
    expectError(fefo, 422, 'FEFO_VIOLATION');
    expect(fefo.body.error.details.issueFirst).toBe(ids.xLot2);
    expectError(await extra('store', body(ids.lotStarch!, '1')), 400, 'VALIDATION_FAILED');
    expectError(await extra('store', body(ids.xLot2!, '6')), 422, 'INSUFFICIENT_STOCK');
    expectError(await extra('store', body(ids.xLot2!, '1', { reason: 'x' })), 400, 'VALIDATION_FAILED');
    const extras = await client.query(`SELECT count(*)::int AS n FROM prod.production_order_lots WHERE order_id = $1 AND is_extra`, [ids.xOrder]);
    expect(extras.rows[0].n).toBe(0);
  });

  it('above prod.extra_issue.deviation_pct (5 %) of the line’s plan it names an OPEN deviation of this batch (owner 2026-12-03; 0077)', async () => {
    const required = await extra('store', body(ids.xLot2!, '1.5'));
    expectError(required, 422, 'DEVIATION_REQUIRED');
    expect(required.body.error.details).toMatchObject({ extraQty: '1.5000', plannedQty: '2.0000', limitQty: '0.1000', pct: '5' });
    const other = await post('planner', '/prod/orders', newOrder({ batchSize: '1000' }));
    const foreign = await post('pdm', '/qa/deviations', { orderId: other.body.id, category: 'MATERIAL', description: 'Spillage recorded on another batch' });
    expectOk(foreign, 201);
    expectError(await extra('store', body(ids.xLot2!, '1.5', { deviationId: foreign.body.id })), 422, 'DEVIATION_NOT_OPEN');
    const dev = await post('pdm', '/qa/deviations', { orderId: ids.xOrder, category: 'MATERIAL', description: 'API spilled at granulation; 1.5 kg top-up needed' });
    expectOk(dev, 201);
    ids.xDeviation = dev.body.id;
    const listed = await get('store', `/prod/orders/${ids.xOrder}/open-deviations`);
    expectOk(listed);
    expect(listed.body).toEqual([{ id: dev.body.id, docNo: dev.body.docNo, category: 'MATERIAL', description: expect.any(String) }]);
  });

  it('issues beyond the plan: an extra plan row, ISSUE + MATERIAL_ISSUE journal to the batch, PM signature; the checker still verifies', async () => {
    const res = await extra('store', body(ids.xLot2!.toLowerCase(), '1.5', { deviationId: ids.xDeviation }));
    expectOk(res, 201);
    expect(res.body).toMatchObject({ kind: 'ISSUE', status: 'ISSUED', extra: true, lotNo: ids.xLot2, qty: '1.5000', reason: 'Spillage at granulation', authorizedByName: expect.any(String) });
    ids.xIssue = res.body.id;
    const row = await client.query(
      `SELECT p.planned_qty::text, p.issued_qty::text, p.potency_pct::text, s.meaning, s.user_id::text AS signer
         FROM prod.production_order_lots p JOIN core.e_signatures s ON s.id = p.extra_esign_id WHERE p.order_id = $1 AND p.is_extra`,
      [ids.xOrder],
    );
    expect(row.rows).toEqual([{ planned_qty: '1.5000', issued_qty: '1.5000', potency_pct: '100.0000', meaning: 'APPROVED', signer: userIds.pdm }]);
    const j = await client.query(
      `SELECT e.event, l.debit::text, l.credit::text FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
        WHERE l.production_order_id = $1 ORDER BY l.id`,
      [ids.xOrder],
    );
    expect(j.rows.at(-1)).toEqual({ event: 'MATERIAL_ISSUE', debit: '15.00', credit: '0.00' });
    // Stages wait for the dispensing checker as for any issue; a different person verifies it.
    expectError(await post('store', `/prod/orders/${ids.xOrder}/issues/${ids.xIssue}/verify`, { signature: sign('REVIEWED') }), 403, 'FORBIDDEN');
    expectOk(await post('op', `/prod/orders/${ids.xOrder}/issues/${ids.xIssue}/verify`, { signature: sign('REVIEWED', 'Checked 1.5 kg') }));
    // Unused extra material goes back like any issue (the latest plan row of the lot).
    expectOk(await post('store', `/prod/orders/${ids.xOrder}/returns`, { barcode: ids.xLot2, qty: '0.5', locationId: ids.loc, reason: 'Left after top-up' }), 201);
    const back = await client.query(`SELECT issued_qty::text FROM prod.production_order_lots WHERE order_id = $1 AND is_extra`, [ids.xOrder]);
    expect(back.rows[0].issued_qty).toBe('1.0000');
  });

  it('the "Extra issuances" report and the batch cost show it separately; values only with fin.costing.view', async () => {
    const forFloor = await get('op', `/prod/extra-issues?orderId=${ids.xOrder}`);
    expectOk(forFloor);
    expect(forFloor.body).toEqual([expect.objectContaining({ batchNo: expect.any(String), lotNo: ids.xLot2, qty: '1.5000', value: null, status: 'VERIFIED', reason: 'Spillage at granulation', issuedOn: TODAY, deviationDocNo: expect.stringMatching(/^DEV-/) })]);
    const forFinance = await get('fm', `/prod/extra-issues?from=${TODAY}&to=${TODAY}`);
    expectOk(forFinance); // prod.view or fin.costing.view
    expect(forFinance.body).toEqual([expect.objectContaining({ lotNo: ids.xLot2, value: '15.00', authorizedByName: expect.any(String), verifiedByName: expect.any(String) })]);
    expectError(await get('qcx', '/prod/extra-issues'), 403, 'FORBIDDEN');
    expectError(await get('op', `/prod/extra-issues?from=${day(1)}&to=${TODAY}`), 400, 'VALIDATION_FAILED');
    expect((await get('op', `/prod/extra-issues?from=${day(1)}&to=${day(2)}`)).body).toEqual([]);
    const cost = await get('fm', `/fin/reports/batch-cost?batchId=${ids.xOrder}&to=${TODAY}`);
    expectOk(cost);
    expect(cost.body.rows[0].cells).toMatchObject({ issued: '35.00', extraIssued: '15.00', returned: '5.00' });
  });

  it('LOT_NOT_APPROVED: an extra issue takes only APPROVED lots (a lot QA put on HOLD)', async () => {
    const held = await receive(ids.xApi!, '5', { assayPct: '100', expiry: 200 });
    await moveLotForTest(await one(`SELECT id FROM inv.lots WHERE lot_no = $1`, [held]), 'HOLD');
    expectError(await extra('store', body(held, '1')), 422, 'LOT_NOT_APPROVED');
  });

  it('DB: an extra plan row needs the PM APPROVED signature on the batch (not the inserter\'s own), and is issued in full in its transaction', async () => {
    const plan = await client.query<{ material_id: string; lot_id: string; extra_esign_id: string; a: string | null; w: string | null }>(
      `SELECT material_id, lot_id, extra_esign_id, planned_assay_pct AS a, planned_water_pct AS w FROM prod.production_order_lots WHERE order_id = $1 AND is_extra`, [ids.xOrder],
    );
    const p = plan.rows[0]!;
    const insert = (esign: string | null) =>
      client.query(
        `INSERT INTO prod.production_order_lots (order_id, material_id, lot_id, planned_qty, potency_pct, planned_assay_pct, planned_water_pct, is_extra, extra_reason, extra_esign_id)
         VALUES ($1, $2, $3, 1, 100, $7, $8, $4, $5, $6)`,
        [ids.xOrder, p.material_id, p.lot_id, esign !== null, esign !== null ? 'DB test' : null, esign, p.a, p.w],
      );
    await expect(inTx(userIds.store!, () => insert(null))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(userIds.pdm!, () => insert(p.extra_esign_id))).rejects.toThrow(/SEGREGATION_OF_DUTIES/);
    await expect(inTx(userIds.store!, () => insert(p.extra_esign_id))).rejects.toThrow(/DEVIATION_REQUIRED/);
    const withDeviation = (deviationId: string) =>
      client.query(
        `INSERT INTO prod.production_order_lots (order_id, material_id, lot_id, planned_qty, potency_pct, planned_assay_pct, planned_water_pct, is_extra, extra_reason, extra_esign_id, extra_deviation_id)
         VALUES ($1, $2, $3, 1, 100, $5, $6, true, 'DB test', $4, $7)`,
        [ids.xOrder, p.material_id, p.lot_id, p.extra_esign_id, p.a, p.w, deviationId],
      );
    const foreign = await client.query<{ id: string }>(`SELECT id FROM qa.deviations WHERE order_id <> $1 LIMIT 1`, [ids.xOrder]);
    await expect(inTx(userIds.store!, () => withDeviation(foreign.rows[0]!.id))).rejects.toThrow(/DEVIATION_NOT_OPEN/);
    await expect(inTx(userIds.store!, () => withDeviation(ids.xDeviation!))).rejects.toThrow(/issued in full/);
    await expect(inTx(userIds.store!, () => client.query(`UPDATE prod.production_order_lots SET extra_deviation_id = NULL WHERE order_id = $1 AND is_extra`, [ids.xOrder]))).rejects.toThrow(/RECORD_LOCKED/);
    const doer = await client.query<{ id: string }>(`SELECT doer_esign_id AS id FROM prod.material_issues WHERE id = $1`, [ids.xIssue]);
    await expect(inTx(userIds.op!, () => insert(doer.rows[0]!.id))).rejects.toThrow(/ESIGN_REQUIRED/);
    await expect(inTx(userIds.store!, () => client.query(`UPDATE prod.production_order_lots SET extra_reason = 'changed' WHERE order_id = $1 AND is_extra`, [ids.xOrder]))).rejects.toThrow(/RECORD_LOCKED/);
  });

  it('within the setting no deviation is needed: at 100 % the line may take its planned quantity again', async () => {
    await inTx('1', () => client.query(`INSERT INTO core.settings (key, value) VALUES ('prod.extra_issue.deviation_pct', '100') ON CONFLICT (company_id, key) DO UPDATE SET value = '100'`));
    try {
      // Extra issues so far 1.5 of a 2.0000 plan: 0.4 more is within 100 %, 0.2 more beyond it is not.
      expectOk(await extra('store', body(ids.xLot2!, '0.4')), 201);
      expectError(await extra('store', body(ids.xLot2!, '0.2')), 422, 'DEVIATION_REQUIRED');
    } finally {
      await inTx('1', () => client.query(`UPDATE core.settings SET value = '5' WHERE key = 'prod.extra_issue.deviation_pct'`));
    }
  });
});

// ---------------------------------------------------------------- stages, line clearance, resource hours (M6 task 4; 0056)

describe('batch stages in routing order, line clearance by IPQA, resource hours per line', () => {
  const sign = (meaning: string, reason = 'Done as instructed') => ({ password: TEST_PASSWORD, meaning, reason });
  const stagesOf = async (orderId: string) => (await get('op', `/prod/orders/${orderId}/stages`)).body as { stages: Body[]; unverifiedIssues: number; resourceHours: Body[] };
  const stageId = async (orderId: string, no: number) => (await stagesOf(orderId)).stages.find((s) => s.stageNo === no)!.id as string;
  const clear = (who: string, orderId: string, stId: string, lineId: string, meaning = 'PERFORMED') =>
    post(who, `/prod/orders/${orderId}/stages/${stId}/clearances`, { productionLineId: lineId, notes: 'Previous product removed, line cleaned', signature: sign(meaning) });
  const check = (who: string, orderId: string, clId: string, action: 'verify' | 'reject', meaning: string, reason = 'Checked on the floor') =>
    post(who, `/prod/orders/${orderId}/clearances/${clId}/${action}`, { signature: sign(meaning, reason) });
  const signStage = (who: string, orderId: string, stId: string, body: Body = {}, meaning = 'PERFORMED') =>
    post(who, `/prod/orders/${orderId}/stages/${stId}/sign`, { productionLineId: ids.line1, machineHours: '2.5', labourHours: '5', signature: sign(meaning), ...body });
  const rawSign = (orderId: string, stId: string, lineId: string) =>
    inTx(userIds.op!, async () => {
      await history('prod.batch_stages', stId, 'PENDING', 'SIGNED', userIds.op);
      await client.query(
        `UPDATE prod.batch_stages SET status = 'SIGNED', production_line_id = $2, machine_hours = 1, labour_hours = 1, ipc_notes = 'raw', signed_by = $3, signed_at = now(),
           sign_esign_id = (SELECT max(id) FROM core.e_signatures) WHERE id = $1`,
        [stId, lineId, userIds.op],
      );
    });

  beforeAll(async () => {
    for (const [key, code] of [['line1', 'GRAN-1'], ['line2', 'COMP-2'], ['line3', 'OLD-3']] as const) {
      const res = await post('pdm', '/master/production-lines', { code, name: `Line ${code}` });
      expectOk(res, 201);
      ids[key] = res.body.id;
    }
    expectOk(await post('pdm', `/master/production-lines/${ids.line3}/deactivate`, { reason: 'Room decommissioned' }), 204);
    // A batch of 4 kg API + 6 kg filler with the file's routing: Granulation (clearance), Compression (clearance, IPC), Packing.
    const fg = await item('FG-STG', 'FG', ids.tab!);
    ids.apiStg = await item('API-STG', 'API', ids.kg!);
    ids.excStg = await item('EXC-STG', 'EXCIPIENT', ids.kg!);
    ids.productStg = await product(fg);
    ids.formulaStg = await approvedFormula(ids.productStg, '1000', [
      { itemId: ids.apiStg, qtyPerBatch: '4', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: ids.excStg, qtyPerBatch: '6', uomId: ids.kg, isFiller: true },
    ]);
    ids.stgLotApi = await receive(ids.apiStg, '10', { assayPct: '100' });
    ids.stgLotExc = await receive(ids.excStg, '10');
    const o = await post('planner', '/prod/orders', newOrder({ productId: ids.productStg, batchSize: '1000' }));
    expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
    ids.stgOrder = o.body.id;
  });

  it('routing: the formula version carries its stages (DRAFT only), a new version copies them, and release copies them to the batch (PENDING)', async () => {
    const f = (await get('pdm', `/master/formulas/${ids.formulaStg}`)).body;
    expect(f.stages.map((s: Body) => [s.stageNo, s.name, s.lineClearanceRequired, s.ipcRequired])).toEqual([
      [1, 'Granulation', true, false],
      [2, 'Compression', true, true],
      [3, 'Packing', false, false],
    ]);
    expectError(await call('put', 'pdm', `/master/formulas/${ids.formulaStg}/stages`, { stages: [] }), 409, 'RECORD_LOCKED');
    expectError(await call('put', 'planner', `/master/formulas/${ids.formulaStg}/stages`, { stages: [] }), 403, 'FORBIDDEN');
    const v2 = await post('pdm', '/master/formulas', { productId: ids.productStg });
    expectOk(v2, 201);
    expect(v2.body.stages.map((s: Body) => s.name)).toEqual(['Granulation', 'Compression', 'Packing']);
    expectError(await call('put', 'pdm', `/master/formulas/${v2.body.id}/stages`, { stages: [{ name: 'Mixing' }, { name: 'mixing' }] }), 400, 'VALIDATION_FAILED');
    const batch = await stagesOf(ids.stgOrder!);
    expect(batch.stages.map((s) => [s.stageNo, s.name, s.status, s.clearances])).toEqual([
      [1, 'Granulation', 'PENDING', []],
      [2, 'Compression', 'PENDING', []],
      [3, 'Packing', 'PENDING', []],
    ]);
    // DB: the batch's stages are fixed once released.
    const fsId = f.stages[0].id;
    await expect(
      inTx(userIds.planner!, () =>
        client.query(
          `INSERT INTO prod.batch_stages (order_id, formula_stage_id, stage_no, name, line_clearance_required, ipc_required, status) VALUES ($1, $2, 9, 'Granulation', true, false, 'PENDING')`,
          [ids.stgOrder, fsId],
        ),
      ),
    ).rejects.toThrow(/RECORD_LOCKED/);
  });

  it('ROUTING_REQUIRED: a formula approved without stages blocks release, in the service and the database', async () => {
    const fg = await item('FG-NOROUTE', 'FG', ids.tab!);
    const p = await product(fg);
    await approvedFormula(p, '1000', [{ itemId: ids.excStg, qtyPerBatch: '1', uomId: ids.kg }], []);
    const o = await post('planner', '/prod/orders', newOrder({ productId: p, batchSize: '1000' }));
    const rc = await get('planner', `/prod/orders/${o.body.id}/release-check`);
    expect(rc.body.problems.map((x: Body) => x.code)).toEqual(['ROUTING_REQUIRED']);
    expectError(await post('planner', `/prod/orders/${o.body.id}/release`), 422, 'ROUTING_REQUIRED');
    // DB: a complete lot plan but no routing.
    const m = o.body.materials[0];
    const lot = (await client.query<{ id: string }>(`SELECT id FROM inv.lots WHERE lot_no = $1`, [ids.stgLotExc])).rows[0]!.id;
    await expect(
      inTx(userIds.planner!, async () => {
        await client.query(`UPDATE prod.production_order_materials SET adjusted_qty = 1 WHERE id = $1`, [m.id]);
        await client.query(`INSERT INTO prod.production_order_lots (order_id, material_id, lot_id, planned_qty) VALUES ($1, $2, $3, 1)`, [o.body.id, m.id, lot]);
        await history('prod.production_orders', o.body.id, 'PLANNED', 'RELEASED', userIds.planner);
        await client.query(`UPDATE prod.production_orders SET status = 'RELEASED', released_by = $2, released_at = now() WHERE id = $1`, [o.body.id, userIds.planner]);
      }),
    ).rejects.toThrow(/ROUTING_REQUIRED/);
  });

  it('line clearance: Production clears and signs; IPQA verifies or rejects (a different person); one open clearance per stage; in stage order', async () => {
    const st1 = await stageId(ids.stgOrder!, 1);
    const st2 = await stageId(ids.stgOrder!, 2);
    const st3 = await stageId(ids.stgOrder!, 3);
    expectError(await clear('op', ids.stgOrder!, st2, ids.line2!), 422, 'STAGE_OUT_OF_ORDER');
    expectError(await clear('op', ids.stgOrder!, st3, ids.line1!), 400, 'VALIDATION_FAILED'); // Packing needs no clearance
    expectError(await clear('op', ids.stgOrder!, st1, ids.line3!), 400, 'VALIDATION_FAILED'); // inactive line
    expectError(await clear('planner', ids.stgOrder!, st1, ids.line1!), 403, 'FORBIDDEN');
    expectError(await clear('ipqa', ids.stgOrder!, st1, ids.line1!), 403, 'FORBIDDEN'); // IPQA checks, does not clear
    expectError(await clear('op', ids.stgOrder!, st1, ids.line1!, 'REVIEWED'), 400, 'VALIDATION_FAILED');
    // The person who clears never checks the clearance.
    const own = await clear('opqa', ids.stgOrder!, st1, ids.line2!);
    expectOk(own, 201);
    const ownId = (own.body.stages[0].clearances[0] as Body).id as string;
    expectError(await check('opqa', ids.stgOrder!, ownId, 'verify', 'REVIEWED'), 403, 'SEGREGATION_OF_DUTIES');
    expectError(await check('op', ids.stgOrder!, ownId, 'verify', 'REVIEWED'), 403, 'FORBIDDEN');
    expectError(await check('ipqa', ids.stgOrder!, ownId, 'verify', 'APPROVED'), 400, 'VALIDATION_FAILED');
    const rejected = await check('ipqa', ids.stgOrder!, ownId, 'reject', 'REJECTED', 'Labels of the previous batch found');
    expectOk(rejected);
    expect(rejected.body.stages[0].clearances[0]).toMatchObject({ status: 'REJECTED', checkedBy: userIds.ipqa, rejectReason: 'Labels of the previous batch found' });
    // Cleared again after the rejection; only one open clearance per stage.
    const again = await clear('op', ids.stgOrder!, st1, ids.line1!);
    expectOk(again, 201);
    expectError(await clear('sup', ids.stgOrder!, st1, ids.line1!), 409, 'ALREADY_EXISTS');
    const clId = (again.body.stages[0].clearances[0] as Body).id as string;
    const ok = await check('ipqa', ids.stgOrder!, clId, 'verify', 'REVIEWED');
    expectOk(ok);
    expect(ok.body.stages[0].clearances.map((c: Body) => [c.productionLineCode, c.status, c.clearedBy, c.checkedBy])).toEqual([
      ['GRAN-1', 'VERIFIED', userIds.op, userIds.ipqa],
      ['COMP-2', 'REJECTED', userIds.opqa, userIds.ipqa],
    ]);
    expectError(await check('ipqa', ids.stgOrder!, clId, 'reject', 'REJECTED'), 409, 'INVALID_TRANSITION');
    // Each signature is stored with its meaning.
    const sigs = await client.query(
      `SELECT d.meaning AS doer, c.meaning AS checker FROM prod.line_clearances l
         JOIN core.e_signatures d ON d.id = l.doer_esign_id JOIN core.e_signatures c ON c.id = l.check_esign_id WHERE l.id = $1`,
      [clId],
    );
    expect(sigs.rows[0]).toEqual({ doer: 'PERFORMED', checker: 'REVIEWED' });
  });

  it('owner 2026-12-01: no stage is signed while an issue of the batch waits for its dispensing checker (DISPENSING_NOT_VERIFIED, service and DB)', async () => {
    const st1 = await stageId(ids.stgOrder!, 1);
    expectError(await signStage('op', ids.stgOrder!, st1), 409, 'INVALID_TRANSITION'); // RELEASED: nothing issued yet
    const issued = await post('store', `/prod/orders/${ids.stgOrder}/issues`, { barcode: ids.stgLotApi, qty: '4', signature: sign('PERFORMED', 'Weighed') });
    expectOk(issued, 201);
    expect((await stagesOf(ids.stgOrder!)).unverifiedIssues).toBe(1);
    expectError(await signStage('op', ids.stgOrder!, st1), 422, 'DISPENSING_NOT_VERIFIED');
    await expect(rawSign(ids.stgOrder!, st1, ids.line1!)).rejects.toThrow(/DISPENSING_NOT_VERIFIED/);
    expectOk(await post('sup', `/prod/orders/${ids.stgOrder}/issues/${issued.body.id}/verify`, { signature: sign('REVIEWED', 'Checked weight') }));
    expect((await stagesOf(ids.stgOrder!)).unverifiedIssues).toBe(0);
  });

  it('stages are signed in order, on the verified line, with hours and the IPC notes the stage requires', async () => {
    const st1 = await stageId(ids.stgOrder!, 1);
    const st2 = await stageId(ids.stgOrder!, 2);
    const st3 = await stageId(ids.stgOrder!, 3);
    expectError(await signStage('op', ids.stgOrder!, st2, { ipcNotes: 'x' }), 422, 'STAGE_OUT_OF_ORDER');
    await expect(rawSign(ids.stgOrder!, st2, ids.line2!)).rejects.toThrow(/STAGE_OUT_OF_ORDER/);
    expectError(await signStage('op', ids.stgOrder!, st1, { productionLineId: ids.line2 }), 422, 'LINE_CLEARANCE_NOT_VERIFIED'); // cleared on GRAN-1
    await expect(rawSign(ids.stgOrder!, st1, ids.line2!)).rejects.toThrow(/LINE_CLEARANCE_NOT_VERIFIED/);
    expectError(await signStage('planner', ids.stgOrder!, st1), 403, 'FORBIDDEN');
    expectError(await signStage('ipqa', ids.stgOrder!, st1), 403, 'FORBIDDEN');
    expectError(await signStage('op', ids.stgOrder!, st1, {}, 'APPROVED'), 400, 'VALIDATION_FAILED');
    expectError(await signStage('op', ids.stgOrder!, st1, { machineHours: '-1' }), 400, 'VALIDATION_FAILED');
    const s1 = await signStage('op', ids.stgOrder!, st1);
    expectOk(s1);
    expect(s1.body.stages[0]).toMatchObject({ status: 'SIGNED', signedBy: userIds.op, productionLineCode: 'GRAN-1', machineHours: '2.5000', labourHours: '5.0000' });
    expectError(await signStage('op', ids.stgOrder!, st1), 409, 'INVALID_TRANSITION');
    // Stage 2: cleared on COMP-2 and verified; a line in use is not deactivated.
    const cl = await clear('op', ids.stgOrder!, st2, ids.line2!);
    expectOk(cl, 201);
    const clId = (cl.body.stages[1].clearances[0] as Body).id as string;
    await expect(inTx(userIds.op!, () => client.query(`UPDATE prod.line_clearances SET checked_by = created_by WHERE id = $1`, [clId]))).rejects.toThrow(
      /SEGREGATION_OF_DUTIES|checked_by|line_clearances_check/,
    );
    expectOk(await check('ipqa', ids.stgOrder!, clId, 'verify', 'REVIEWED'));
    expectError(await post('pdm', `/master/production-lines/${ids.line2}/deactivate`, { reason: 'Maintenance' }), 409, 'IN_USE');
    expectError(await signStage('sup', ids.stgOrder!, st2, { productionLineId: ids.line2 }), 422, 'IPC_NOTES_REQUIRED');
    const s2 = await signStage('sup', ids.stgOrder!, st2, { productionLineId: ids.line2, machineHours: '3', labourHours: '6', ipcNotes: 'Hardness 8 to 10 kp, weight 500 mg +/- 5 %, all in limits' });
    expectOk(s2);
    expect(s2.body.stages[1]).toMatchObject({ status: 'SIGNED', signedBy: userIds.sup, ipcNotes: expect.stringContaining('Hardness') });
    // Stage 3 needs no clearance; it is signed on any active line.
    expectOk(await signStage('op', ids.stgOrder!, st3, { machineHours: '1', labourHours: '2.25' }));
    const done = await stagesOf(ids.stgOrder!);
    expect(done.stages.every((s) => s.status === 'SIGNED')).toBe(true);
    expect(done.resourceHours).toEqual([
      { productionLineId: ids.line1, productionLineCode: 'GRAN-1', machineHours: '3.5000', labourHours: '7.2500' },
      { productionLineId: ids.line2, productionLineCode: 'COMP-2', machineHours: '3.0000', labourHours: '6.0000' },
    ]);
    // Each signature: meaning PERFORMED, history by the signer.
    const hist = await client.query(
      `SELECT h.actor_id::text, s.meaning FROM core.status_history h JOIN core.e_signatures s ON s.id = h.esign_id
        WHERE h.entity_table = 'prod.batch_stages' AND h.entity_id = $1 AND h.to_status = 'SIGNED'`,
      [st2],
    );
    expect(hist.rows).toEqual([{ actor_id: userIds.sup, meaning: 'PERFORMED' }]);
    // DB: a signed stage never changes.
    await expect(inTx(userIds.op!, () => client.query(`UPDATE prod.batch_stages SET ipc_notes = 'changed' WHERE id = $1`, [st2]))).rejects.toThrow(/RECORD_LOCKED/);
    // The line is free again once its stage is signed.
    expectOk(await post('pdm', `/master/production-lines/${ids.line2}/deactivate`, { reason: 'Maintenance' }), 204);
    expectOk(await post('pdm', `/master/production-lines/${ids.line2}/activate`, {}), 204);
  });

  it('production lines: the Production Manager keeps them; the floor lists the active ones under prod.view', async () => {
    expectError(await post('planner', '/master/production-lines', { code: 'X-1', name: 'X' }), 403, 'FORBIDDEN');
    expectError(await post('op', '/master/production-lines', { code: 'X-1', name: 'X' }), 403, 'FORBIDDEN');
    expectError(await post('pdm', '/master/production-lines', { code: 'GRAN-1', name: 'Again' }), 409, 'ALREADY_EXISTS');
    const floor = await get('op', '/prod/production-lines');
    expectOk(floor);
    expect((floor.body as Body[]).map((l) => l.code)).toEqual(expect.arrayContaining(['GRAN-1', 'COMP-2']));
    expect((floor.body as Body[]).map((l) => l.code)).not.toContain('OLD-3');
  });
});
