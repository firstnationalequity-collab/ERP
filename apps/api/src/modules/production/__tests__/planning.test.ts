// Planning / MRP (PLN-01, 03, 04; owner 2026-12-05; 0107): demand from confirmed sales orders and forecasts, FG
// netting into planned batches, material explosion netted separately against approved, quarantine, open PO / PR and
// customer stock, needed-by dates; one-click DRAFT requisition and PLANNED batches; every refusal (service and DB).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday, setTestToday } from '../../../core/dates';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { type Actor } from '../../../core/transition/transition';
import { createLot, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { arCustomer, arOrder, arPost, arProductFixture, assertArOk } from '../../../test/ar-delivery-fixtures';
import { orderAgainstRequisition } from '../../../test/purchase-order-fixtures';
import { resetTestToday } from '../../../test/clock';
import { addMonths, netNeeds } from '../planning.service';
import { Decimal } from 'decimal.js';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday(); // 2026-11-30 (test clock)
let seq = 0;

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'put', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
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

async function item(code: string, type: string, baseUom: string, qcRequired: boolean): Promise<string> {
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

/** A received lot of `qty` base units (APPROVED, or QUARANTINE when the item needs QC). */
async function receive(itemId: string, qty: string): Promise<void> {
  await withTransaction({ userId: actors.store!.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, actors.store!, { source: 'GRN', itemId, lotNo: `MRP-${++seq}`, unitCost: '10', expiryDate: addDays(TODAY, 700) });
    await postMovement(tx, actors.store!, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: `9${seq}` });
  });
}

const sign = { signature: { password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Checked for planning test' } };
const rmOfProduct = async (productId: string) =>
  one(`SELECT l.item_id::text AS id FROM master.master_formula_lines l JOIN master.master_formulas f ON f.id = l.formula_id
        WHERE f.product_id = $1 AND f.status = 'APPROVED'`, [productId]);

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['planner', ['PLANNER']], ['pdm', ['PRODUCTION_MANAGER']], ['qam', ['QA_MANAGER']], ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']], ['buyer', ['PURCHASE_OFFICER']], ['pm', ['PURCHASE_MANAGER']], ['op', ['PRODUCTION_OPERATOR']],
  ] as const) {
    userIds[name] = await createTestUser({ username: `mrp_${name}`, roleCodes: [...roles] });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds[name]!));
    actors[name] = { userId: userIds[name]!, companyId: '1', permissions: new Set(keys) };
    tokens[name] = (await request(app).post('/api/v1/core/auth/login').send({ username: `mrp_${name}`, password: TEST_PASSWORD })).body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('MTAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('MKG', 'Kilogram') RETURNING id`);
    ids.cat = await one(mappedCategorySql('MRPC', 'Planning'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MRPW', 'Planning store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'P1', 'Bay P1') RETURNING id`, [wh]);
  });
  // Vendor with approved sources (open PO fixture).
  ids.vendor = await inTx(userIds.buyer!, async () => {
    const v = await one(`INSERT INTO master.vendors (code, name, ntn, is_foreign, country, currency, status) VALUES ('MRPV', 'MRPV', '1234567', false, 'PK', 'PKR', 'DRAFT') RETURNING id`);
    await history('master.vendors', v, null, 'DRAFT', userIds.buyer);
    return v;
  });
  await inTx(userIds.pm!, async () => {
    await history('master.vendors', ids.vendor!, 'DRAFT', 'ACTIVE', userIds.pm);
    await client.query(`UPDATE master.vendors SET status = 'ACTIVE' WHERE id = $1`, [ids.vendor]);
  });

  // Product A (own, from the AR fixture): 1,000 RELEASED tablets; batch output 1,010; 1 RM per batch.
  ids.customer = await arCustomer('100000000');
  const a = await arProductFixture({ price: '100', taxRate: '0', qty: '1000' });
  Object.assign(ids, { productA: a.productId, fgA: a.itemId });
  ids.rmA = await rmOfProduct(a.productId);
  await receive(ids.rmA!, '2'); // 2 APPROVED
  const so = await arOrder(ids.customer!, a, '3000', '2026-12-20');
  assertArOk(await arPost('se', `/sales/orders/${so.id}/confirm`));

  // Product C (toll, from the AR fixture): RM supplied by the customer.
  ids.tollCustomer = await arCustomer('100000000', true);
  const c = await arProductFixture({ price: '100', taxRate: '0', qty: '1000', tollCustomerId: ids.tollCustomer });
  Object.assign(ids, { productC: c.productId });
  ids.rmC = await rmOfProduct(c.productId);

  // Product B (own, this file's items): 1,000 tablets = 10 kg RM1 (no QC) + 5 kg RM2 (QC).
  ids.fgB = await item('MRP-FG-B', 'FG', ids.tab!, true);
  ids.rm1 = await item('MRP-RM1', 'RM', ids.kg!, false);
  ids.rm2 = await item('MRP-RM2', 'RM', ids.kg!, true);
  ids.productB = await inTx('1', () => one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [ids.fgB]));
  const f = await call('post', 'pdm', '/master/formulas', { productId: ids.productB, batchSize: '1000', batchUomId: ids.tab, yieldMinPct: '98', yieldMaxPct: '101' });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines: [
    { itemId: ids.rm1, qtyPerBatch: '10', uomId: ids.kg },
    { itemId: ids.rm2, qtyPerBatch: '5', uomId: ids.kg },
  ] }));
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/stages`, { stages: [{ name: 'Packing', lineClearanceRequired: false, ipcRequired: false }] }));
  const sub = await call('post', 'pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await call('post', 'qam', `/core/approvals/${sub.body.approvalId}/approve`, sign));
  await receive(ids.fgB!, '500'); // FG in QUARANTINE
  await receive(ids.rm1!, '30'); // APPROVED
  await receive(ids.rm2!, '4'); // QUARANTINE
  for (const itemId of [ids.rm1!, ids.rm2!]) {
    const s = await inTx(userIds.buyer!, async () => {
      const x = await one(`INSERT INTO master.approved_sources (vendor_id, item_id, manufacturer, manufacturing_site, status) VALUES ($1, $2, 'Maker', 'Site A', 'PENDING') RETURNING id`, [ids.vendor, itemId]);
      await history('master.approved_sources', x, null, 'PENDING', userIds.buyer);
      return x;
    });
    await inTx(userIds.qam!, async () => {
      await history('master.approved_sources', s, 'PENDING', 'APPROVED', userIds.qam);
      await client.query(`UPDATE master.approved_sources SET status = 'APPROVED' WHERE id = $1`, [s]);
    });
  }
  // Open PO (DRAFT) for 3 kg RM2 and an open DRAFT requisition for 1 kg RM2.
  const po = await orderAgainstRequisition(app, tokens.buyer!, { poDate: TODAY, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR', lines: [{ itemId: ids.rm2, qty: '3', unitPrice: '100' }] });
  expectOk(po, 201);
  expectOk(await call('post', 'buyer', '/purch/prs', { prDate: TODAY, department: 'Procurement', lines: [{ itemId: ids.rm2, qty: '1' }] }), 201);
  // A PLANNED batch of B on 10-12-2026: 1,000 tablets of supply, 10 kg RM1 + 5 kg RM2 of need.
  expectOk(await call('post', 'planner', '/prod/orders', { productId: ids.productB, plannedDate: '2026-12-10' }), 201);
}, 300_000);

afterAll(async () => {
  resetTestToday();
  await client.end();
});

describe('netting arithmetic', () => {
  it('finds the first date the cumulative need passes the supply', () => {
    const needs = [{ date: '2026-12-10', qty: new Decimal(5) }, { date: '2026-11-30', qty: new Decimal(5) }];
    expect(netNeeds(needs, new Decimal(8))).toMatchObject({ neededBy: '2026-12-10' });
    expect(netNeeds(needs, new Decimal(8)).short.toFixed(4)).toBe('2.0000');
    expect(netNeeds(needs, new Decimal(10))).toMatchObject({ neededBy: null });
    expect(addMonths('2026-11-01', 3)).toBe('2027-02-01');
  });
});

describe('forecasts (prod.plan.manage)', () => {
  it('lets the Planner set and change a forecast per product per month; refuses others and past months (service and DB)', async () => {
    expectError(await call('put', 'buyer', '/prod/forecasts', { productId: ids.productA, month: '2026-12-01', qty: '2000' }), 403, 'FORBIDDEN');
    expectError(await call('put', 'planner', '/prod/forecasts', { productId: ids.productA, month: '2026-10-01', qty: '1' }), 400, 'VALIDATION_FAILED');
    expectError(await call('put', 'planner', '/prod/forecasts', { productId: ids.productA, month: '2026-12-15', qty: '1' }), 400, 'VALIDATION_FAILED');
    expectOk(await call('put', 'planner', '/prod/forecasts', { productId: ids.productA, month: '2026-12-01', qty: '1500' }));
    const changed = await call('put', 'planner', '/prod/forecasts', { productId: ids.productA, month: '2026-12-01', qty: '2000', notes: 'Tender' });
    expectOk(changed);
    expect(changed.body).toMatchObject({ month: '2026-12-01', qty: '2000.0000', notes: 'Tender' });
    for (const [productId, month, qty] of [[ids.productA, '2027-01-01', '5000'], [ids.productB, '2026-12-01', '2500'], [ids.productC, '2026-12-01', '3000']]) {
      expectOk(await call('put', 'planner', '/prod/forecasts', { productId, month, qty }));
    }
    const list = await call('get', 'op', `/prod/forecasts?productId=${ids.productA}`);
    expect(list.body.map((r: Body) => [r.month, r.qty])).toEqual([['2026-12-01', '2000.0000'], ['2027-01-01', '5000.0000']]);
    await expect(inTx(userIds.buyer!, () => client.query(`INSERT INTO prod.demand_forecasts (product_id, month, qty) VALUES ($1, '2027-02-01', 1)`, [ids.productA])))
      .rejects.toThrow(/FORBIDDEN/);
    await expect(inTx(userIds.planner!, () => client.query(`INSERT INTO prod.demand_forecasts (product_id, month, qty) VALUES ($1, '2026-10-01', 1)`, [ids.productA])))
      .rejects.toThrow(/VALIDATION_FAILED/);
    await expect(inTx(userIds.planner!, () => client.query(`UPDATE prod.demand_forecasts SET month = '2027-03-01' WHERE product_id = $1 AND month = '2027-01-01'`, [ids.productA])))
      .rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(userIds.planner!, () => client.query(`DELETE FROM prod.demand_forecasts WHERE product_id = $1`, [ids.productA]))).rejects.toThrow();
  });
});

describe('plan (PLN-03)', () => {
  it('refuses anyone but the Planner', async () => {
    expectError(await call('post', 'op', '/prod/plans', { months: 3 }), 403, 'FORBIDDEN');
    expectError(await call('post', 'planner', '/prod/plans', { months: 13 }), 400, 'VALIDATION_FAILED');
  });

  it('nets FG demand into batches and explodes materials with separate supply columns and needed-by dates', async () => {
    const res = await call('post', 'planner', '/prod/plans', { months: 3 });
    expectOk(res, 201);
    ids.plan = res.body.id;
    expect(res.body).toMatchObject({ docNo: expect.stringMatching(/^MRP-\d{4}-\d{5}$/), planDate: TODAY, horizonFrom: '2026-11-01', horizonTo: '2027-01-31', leadDays: 14, prId: null });
    const product = (id: string) => res.body.productLines.find((p: Body) => p.productId === id);
    // A: orders 3,000 (Dec) vs forecast 2,000 (Dec) → 3,000; + 5,000 (Jan) = 8,000; 1,000 released → 7,000 → 7 × 1,010.
    expect(product(ids.productA!)).toMatchObject({
      orderDemand: '3000.0000', forecastDemand: '7000.0000', demand: '8000.0000', releasedStock: '1000.0000', pendingStock: '0.0000',
      openBatches: '0.0000', netRequirement: '7000.0000', batchOutput: '1010.0000', plannedBatches: 7, neededBy: '2026-12-20', plannedDate: '2026-12-06', problem: null,
    });
    // B: forecast 2,500 (Dec, needed from 01-12); 500 in quarantine + a PLANNED batch of 1,000 → 1,000 → 1 batch, from today.
    expect(product(ids.productB!)).toMatchObject({
      orderDemand: '0.0000', demand: '2500.0000', pendingStock: '500.0000', openBatches: '1000.0000', netRequirement: '1000.0000',
      plannedBatches: 1, neededBy: '2026-12-01', plannedDate: TODAY,
    });
    expect(product(ids.productC!)).toMatchObject({ demand: '3000.0000', releasedStock: '1000.0000', plannedBatches: 2 });
    const material = (itemId: string) => res.body.materials.find((m: Body) => m.itemId === itemId);
    expect(material(ids.rmA!)).toMatchObject({ supplierCustomerId: null, grossQty: '7.0000', approvedQty: '2.0000', shortfallQty: '5.0000', neededBy: '2026-12-06' });
    // RM1: 10 (new batch, today) + 10 (PLANNED batch) = 20 against 30 approved: covered.
    expect(material(ids.rm1!)).toMatchObject({ grossQty: '20.0000', approvedQty: '30.0000', shortfallQty: '0.0000', neededBy: null });
    // RM2: 5 today + 5 on 10-12 = 10 against 4 quarantine + 3 open PO + 1 open requisition → 2 short from 10-12.
    expect(material(ids.rm2!)).toMatchObject({
      grossQty: '10.0000', approvedQty: '0.0000', quarantineQty: '4.0000', openPoQty: '3.0000', openPrQty: '1.0000', customerStockQty: '0.0000',
      shortfallQty: '2.0000', neededBy: '2026-12-10',
    });
    // Toll line: netted only against the customer's own stock; the customer is to supply it.
    expect(material(ids.rmC!)).toMatchObject({ supplierCustomerId: ids.tollCustomer, grossQty: '2.0000', approvedQty: '0.0000', openPoQty: '0.0000', shortfallQty: '2.0000' });
    expect((await call('get', 'op', '/prod/plans')).body[0]).toMatchObject({ id: ids.plan, shortfalls: 3 });
  });

  it('keeps a plan as a snapshot (DB)', async () => {
    await expect(inTx(userIds.planner!, () => client.query(`UPDATE prod.mrp_plan_materials SET shortfall_qty = 0, gross_qty = 1, approved_qty = 1 WHERE plan_id = $1 AND item_id = $2`, [ids.plan, ids.rmA])))
      .rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(userIds.planner!, () => client.query(`UPDATE prod.mrp_plans SET lead_days = 3 WHERE id = $1`, [ids.plan]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(userIds.op!, () => client.query(`INSERT INTO prod.mrp_plans (doc_no, plan_date, horizon_from, horizon_to, lead_days) VALUES ('X', $1, '2026-11-01', '2026-11-30', 1)`, [TODAY])))
      .rejects.toThrow(/FORBIDDEN/);
    await expect(inTx(userIds.planner!, () => client.query(`DELETE FROM prod.mrp_plan_products WHERE plan_id = $1`, [ids.plan]))).rejects.toThrow();
  });
});

describe('actions from a plan (PLN-04)', () => {
  it('creates one DRAFT requisition for the own shortfalls, with the department; refuses a second', async () => {
    expectError(await call('post', 'buyer', `/prod/plans/${ids.plan}/requisition`, { department: 'Production' }), 403, 'FORBIDDEN');
    const res = await call('post', 'planner', `/prod/plans/${ids.plan}/requisition`, { department: 'Production' });
    expectOk(res);
    expect(res.body.prDocNo).toMatch(/^PR-/);
    ids.pr = res.body.prId;
    const pr = await call('get', 'buyer', `/purch/prs/${ids.pr}`);
    expect(pr.body).toMatchObject({ status: 'DRAFT', department: 'Production', requiredBy: '2026-12-06', createdBy: expect.anything() });
    expect(pr.body.lines.map((l: Body) => [l.itemId, l.qty]).sort()).toEqual([[ids.rmA, '5.0000'], [ids.rm2, '2.0000']].sort());
    expectError(await call('post', 'planner', `/prod/plans/${ids.plan}/requisition`, { department: 'Production' }), 409, 'PLAN_ALREADY_ACTIONED');
  });

  it('creates the planned batches as PLANNED production orders, once (service and DB)', async () => {
    expectError(await call('post', 'op', `/prod/plans/${ids.plan}/production-orders`), 403, 'FORBIDDEN');
    const res = await call('post', 'planner', `/prod/plans/${ids.plan}/production-orders`);
    expectOk(res);
    const product = (id: string) => res.body.productLines.find((p: Body) => p.productId === id);
    expect(product(ids.productA!).orders).toHaveLength(7);
    expect(product(ids.productB!).orders).toHaveLength(1);
    expect(product(ids.productC!).orders).toHaveLength(2);
    expect(product(ids.productA!).orders.every((o: Body) => o.status === 'PLANNED')).toBe(true);
    const order = await call('get', 'op', `/prod/orders/${product(ids.productA!).orders[0].id}`);
    expect(order.body).toMatchObject({ plannedDate: '2026-12-06', status: 'PLANNED', notes: expect.stringContaining(res.body.docNo) });
    expectError(await call('post', 'planner', `/prod/plans/${ids.plan}/production-orders`), 409, 'PLAN_ALREADY_ACTIONED');
    // DB: no more batches than planned on a line.
    const extra = await call('post', 'planner', '/prod/orders', { productId: ids.productB, plannedDate: '2026-12-11' });
    expectOk(extra, 201);
    const line = product(ids.productB!).id as string;
    await expect(inTx(userIds.planner!, () => client.query(`INSERT INTO prod.mrp_plan_orders (plan_product_id, production_order_id) VALUES ($1, $2)`, [line, extra.body.id])))
      .rejects.toThrow(/PLAN_ALREADY_ACTIONED/);
  });

  it('nets the new requisition and batches in the next plan; a plan of another day is not acted on', async () => {
    const res = await call('post', 'planner', '/prod/plans', { months: 3 });
    expectOk(res, 201);
    const product = (id: string) => res.body.productLines.find((p: Body) => p.productId === id);
    expect(product(ids.productA!)).toMatchObject({ openBatches: '7070.0000', netRequirement: '0.0000', plannedBatches: 0 });
    const rmA = res.body.materials.find((m: Body) => m.itemId === ids.rmA);
    expect(rmA).toMatchObject({ grossQty: '7.0000', approvedQty: '2.0000', openPrQty: '5.0000', shortfallQty: '0.0000' });
    // DB: a plan names only a DRAFT requisition its Planner created.
    const other = await call('post', 'buyer', '/purch/prs', { prDate: TODAY, department: 'Procurement', lines: [{ itemId: ids.rm1, qty: '1' }] });
    expectOk(other, 201);
    await expect(inTx(userIds.planner!, () => client.query(`UPDATE prod.mrp_plans SET pr_id = $2 WHERE id = $1`, [res.body.id, other.body.id])))
      .rejects.toThrow(/VALIDATION_FAILED/);
    setTestToday(addDays(TODAY, 1));
    try {
      expectError(await call('post', 'planner', `/prod/plans/${res.body.id}/requisition`, { department: 'Production' }), 409, 'INVALID_TRANSITION');
    } finally {
      resetTestToday();
    }
  });
});
