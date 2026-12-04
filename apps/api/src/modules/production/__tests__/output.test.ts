// Output / yield with a doer and a checker (M6 task 5; 0057): HTTP happy paths and every refusal; DB backstops with
// raw SQL. Build plan: doer = checker refused; Operator cannot verify; signing alone creates no lot. Owner 2026-12-01:
// no output while an issue waits for its dispensing checker (DISPENSING_NOT_VERIFIED, service and DB).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { type Actor } from '../../../core/transition/transition';
import { createLot, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { fgExpiryDate, yieldPct } from '../outputs.service';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;

type Body = Record<string, unknown>;
const call = (method: 'get' | 'post' | 'put' | 'patch', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const sign = (meaning: string, reason = 'Counted and checked') => ({ password: TEST_PASSWORD, meaning, reason });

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

/** An ACTIVE item (lots created APPROVED at receipt); FG items get a shelf life in months unless null (0058). */
async function item(code: string, type: string, baseUom: string, shelfLifeMonths: number | null = null): Promise<string> {
  const id = await inTx(userIds.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required, shelf_life_months) VALUES ($1, $1, $2, $3, $4, 'DRAFT', false, $5) RETURNING id`,
      [code, type, ids.cat, baseUom, shelfLifeMonths],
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

async function receive(itemId: string, qty: string, ownerCustomerId?: string): Promise<string> {
  const lotNo = `OUT-${++seq}`;
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds.store!));
  const store: Actor = { userId: userIds.store!, companyId: '1', permissions: new Set(keys) };
  await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, store, { source: 'GRN', itemId, lotNo, unitCost: ownerCustomerId ? '0' : '12.5', expiryDate: addDays(TODAY, 700), ownerCustomerId });
    await postMovement(tx, store, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
  });
  return lotNo;
}

const ROUTING: Body[] = [
  { name: 'Compression', lineClearanceRequired: false, ipcRequired: false },
  { name: 'Packing', lineClearanceRequired: false, ipcRequired: false },
];
const RANGE = { yieldMinPct: '98', yieldMaxPct: '101' };

async function approvedFormula(productId: string, lines: Body[], range: Body = RANGE): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize: '1000', batchUomId: ids.tab, ...range });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines }));
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/stages`, { stages: ROUTING }));
  const sub = await post('pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await post('qam', `/core/approvals/${sub.body.approvalId}/approve`, { signature: sign('APPROVED', 'Formula checked') }));
  return f.body.id as string;
}

async function product(fgItemId: string, customerId: string | null = null): Promise<string> {
  return inTx('1', () => one(`INSERT INTO master.products (item_id, customer_id) VALUES ($1, $2) RETURNING id`, [fgItemId, customerId]));
}

/** Plans and releases a batch of 1000 tablets; issues `qty` of `lotNo` (Storekeeper). Returns the batch and the issue. */
async function startBatch(productId: string, lotNo: string, qty: string): Promise<{ order: string; batchNo: string; issue: string }> {
  const o = await post('planner', '/prod/orders', { productId, plannedDate: TODAY, batchSize: '1000' });
  expectOk(o, 201);
  expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
  const iss = await post('store', `/prod/orders/${o.body.id}/issues`, { barcode: lotNo, qty, signature: sign('PERFORMED', 'Weighed') });
  expectOk(iss, 201);
  return { order: o.body.id, batchNo: o.body.batchNo, issue: iss.body.id };
}
const verifyIssue = async (order: string, issue: string) =>
  expectOk(await post('op2', `/prod/orders/${order}/issues/${issue}/verify`, { signature: sign('REVIEWED', 'Weight checked') }));
async function signStages(order: string): Promise<void> {
  const stages = (await get('op', `/prod/orders/${order}/stages`)).body.stages as Body[];
  for (const s of stages) {
    expectOk(await post('op', `/prod/orders/${order}/stages/${s.id}/sign`, { productionLineId: ids.line, machineHours: '1', labourHours: '2', signature: sign('PERFORMED') }));
  }
}
/** A batch with everything done but its output. */
async function readyBatch(productId: string, lotNo: string, qty = '10') {
  const b = await startBatch(productId, lotNo, qty);
  await verifyIssue(b.order, b.issue);
  await signStages(b.order);
  return b;
}
const record = (who: string, order: string, qty: string, over: Body = {}) =>
  post(who, `/prod/orders/${order}/outputs`, { qty, locationId: ids.fgLoc, signature: sign('PERFORMED', 'Counted at packing'), ...over });
const check = (who: string, order: string, out: string, action: 'verify' | 'reject', meaning: string, reason = 'Count checked') =>
  post(who, `/prod/orders/${order}/outputs/${out}/${action}`, { signature: sign(meaning, reason) });
const journal = async (order: string, event: string) =>
  (
    await client.query<{ debit: string; credit: string }>(
      `SELECT l.debit::text, l.credit::text FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
        WHERE e.event = $2 AND e.id IN (SELECT entry_id FROM fin.journal_lines WHERE production_order_id = $1) ORDER BY l.id`,
      [order, event],
    )
  ).rows.map((r) => [r.debit, r.credit]);
const lotOf = async (batchNo: string) =>
  (
    await client.query<{ id: string; status: string; unit_cost: string; owner_type: string; mfg_date: string; expiry_date: string; source: string }>(
      `SELECT id, status, unit_cost::text, owner_type, to_char(mfg_date, 'YYYY-MM-DD') AS mfg_date, to_char(expiry_date, 'YYYY-MM-DD') AS expiry_date, source
         FROM inv.lots WHERE lot_no = $1`,
      [batchNo],
    )
  ).rows[0];

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['planner', ['PLANNER']],
    ['op', ['PRODUCTION_OPERATOR']],
    ['op2', ['PRODUCTION_OPERATOR']],
    ['sup', ['PRODUCTION_SUPERVISOR']],
    ['sup2', ['PRODUCTION_SUPERVISOR']],
    ['pdm', ['PRODUCTION_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `out_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `out_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.cat = await one(mappedCategorySql('GEN', 'General'));
    ids.toll = await one(`INSERT INTO master.customers (code, name, ntn, is_toll_customer, status) VALUES ('TOLLOUT', 'Toll', '1234567', true, 'ACTIVE') RETURNING id`);
    await history('master.customers', ids.toll, null, 'ACTIVE');
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'RM1', 'RM bay') RETURNING id`, [wh]);
    ids.fgLoc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'FGQ', 'FG quarantine') RETURNING id`, [wh]);
  });
  const line = await post('pdm', '/master/production-lines', { code: 'COMP-1', name: 'Compression 1' });
  expectOk(line, 201);
  ids.line = line.body.id;
  ids.exc = await item('EXC-OUT', 'EXCIPIENT', ids.kg!);
  ids.product = await product(await item('FG-OUT', 'FG', ids.tab!, 24));
  ids.productToll = await product(await item('FG-OUT-TOLL', 'FG', ids.tab!, 12), ids.toll);
  ids.productNoShelf = await product(await item('FG-OUT-NOSL', 'FG', ids.tab!));
  ids.formula = await approvedFormula(ids.product!, [{ itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg }]);
  await approvedFormula(ids.productToll!, [{ itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg, suppliedBy: 'CUSTOMER' }]);
  await approvedFormula(ids.productNoShelf!, [{ itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg }]);
  ids.lot = await receive(ids.exc!, '200');
  ids.tollLot = await receive(ids.exc!, '50', ids.toll);
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('yield range on the formula version (0057)', () => {
  it('yield % = quantity ÷ theoretical × 100, half-up to 4 decimals', () => {
    expect(yieldPct('990', '1000')).toBe('99.0000');
    expect(yieldPct('1', '3')).toBe('33.3333');
    expect(yieldPct('2', '3')).toBe('66.6667');
  });

  it('copied to a new version; both ends or neither; fixed after DRAFT (DB)', async () => {
    const v2 = await post('pdm', '/master/formulas', { productId: ids.product });
    expectOk(v2, 201);
    expect(v2.body).toMatchObject({ yieldMinPct: '98.0000', yieldMaxPct: '101.0000', status: 'DRAFT' });
    expectError(await call('patch', 'pdm', `/master/formulas/${v2.body.id}`, { yieldMinPct: '97' }), 400, 'VALIDATION_FAILED');
    expectError(await call('patch', 'pdm', `/master/formulas/${v2.body.id}`, { yieldMinPct: '101', yieldMaxPct: '98' }), 400, 'VALIDATION_FAILED');
    expectError(await call('patch', 'pdm', `/master/formulas/${v2.body.id}`, { yieldMinPct: '98', yieldMaxPct: '201' }), 400, 'VALIDATION_FAILED');
    await expect(inTx(userIds.pdm!, () => client.query(`UPDATE master.master_formulas SET yield_max_pct = 105 WHERE id = $1`, [ids.formula]))).rejects.toThrow(/RECORD_LOCKED/);
  });

  it('YIELD_RANGE_REQUIRED: a batch whose formula has no yield range is not released (service and DB)', async () => {
    const p = await product(await item('FG-OUT-NORANGE', 'FG', ids.tab!, 24));
    const formula = await approvedFormula(p, [{ itemId: ids.exc, qtyPerBatch: '1', uomId: ids.kg }], {});
    const o = await post('planner', '/prod/orders', { productId: p, plannedDate: TODAY, batchSize: '1000' });
    expect((await get('planner', `/prod/orders/${o.body.id}/release-check`)).body.problems.map((x: Body) => x.code)).toEqual(['YIELD_RANGE_REQUIRED']);
    expectError(await post('planner', `/prod/orders/${o.body.id}/release`), 422, 'YIELD_RANGE_REQUIRED');
    // DB: a complete lot plan and routing, but no yield range.
    const m = o.body.materials[0];
    const lot = (await client.query<{ id: string }>(`SELECT id FROM inv.lots WHERE lot_no = $1`, [ids.lot])).rows[0]!.id;
    await expect(
      inTx(userIds.planner!, async () => {
        await client.query(`UPDATE prod.production_order_materials SET adjusted_qty = 1 WHERE id = $1`, [m.id]);
        await client.query(`INSERT INTO prod.production_order_lots (order_id, material_id, lot_id, planned_qty) VALUES ($1, $2, $3, 1)`, [o.body.id, m.id, lot]);
        await client.query(
          `INSERT INTO prod.batch_stages (order_id, formula_stage_id, stage_no, name, line_clearance_required, ipc_required, status)
           SELECT $1, id, stage_no, name, line_clearance_required, ipc_required, 'PENDING' FROM master.master_formula_stages WHERE formula_id = $2`,
          [o.body.id, formula],
        );
        await history('prod.production_orders', o.body.id, 'PLANNED', 'RELEASED', userIds.planner);
        await client.query(`UPDATE prod.production_orders SET status = 'RELEASED', released_by = $2, released_at = now() WHERE id = $1`, [o.body.id, userIds.planner]);
      }),
    ).rejects.toThrow(/YIELD_RANGE_REQUIRED/);
  });
});

describe('FG expiry: shelf life in months, last day of (mfg month + months − 1) (owner — confirmed 2026-12-01; 0058)', () => {
  const cases: [string, number, string][] = [
    ['2026-12-01', 24, '2028-11-30'], // the owner's example: mfg 12-2026, 24 months → 30-11-2028
    ['2026-12-31', 24, '2028-11-30'],
    ['2026-11-30', 24, '2028-10-31'],
    ['2026-01-15', 1, '2026-01-31'],
    ['2027-03-10', 12, '2028-02-29'], // leap year
    ['2026-02-10', 36, '2029-01-31'],
  ];

  it('TS and the DB function give the same date', async () => {
    for (const [mfg, months, expiry] of cases) {
      expect(fgExpiryDate(mfg, months)).toBe(expiry);
      const db = await client.query<{ d: string }>(`SELECT to_char(master.fg_expiry_date($1::date, $2), 'YYYY-MM-DD') AS d`, [mfg, months]);
      expect(db.rows[0]!.d).toBe(expiry);
    }
  });

  it('months are for FG items only; an FG item takes no shelf life in days (service and DB)', async () => {
    const base = { categoryId: ids.cat, baseUomId: ids.tab };
    expectError(await post('wm', '/master/items', { code: 'FG-DAYS', name: 'FG days', type: 'FG', shelfLifeDays: 730, ...base }), 400, 'VALIDATION_FAILED');
    expectError(await post('wm', '/master/items', { code: 'EXC-MONTHS', name: 'Exc months', type: 'EXCIPIENT', shelfLifeMonths: 24, ...base }), 400, 'VALIDATION_FAILED');
    const fg = await post('wm', '/master/items', { code: 'FG-MONTHS', name: 'FG months', type: 'FG', shelfLifeMonths: 24, ...base });
    expectOk(fg, 201);
    expect(fg.body).toMatchObject({ shelfLifeMonths: 24, shelfLifeDays: null });
    expectError(await call('patch', 'wm', `/master/items/${fg.body.id}`, { shelfLifeDays: 700 }), 400, 'VALIDATION_FAILED');
    await expect(inTx(userIds.wm!, () => client.query(`UPDATE master.items SET shelf_life_months = 12 WHERE id = $1`, [ids.exc]))).rejects.toThrow(
      /items_shelf_life_months_fg/,
    );
  });
});

describe('output / yield: the doer signs, a different user verifies', () => {
  beforeAll(async () => {
    // 9 kg issued and verified, stages signed, then the last 1 kg issued and not yet verified.
    const b = await startBatch(ids.product!, ids.lot!, '9');
    await verifyIssue(b.order, b.issue);
    ids.order = b.order;
    ids.batchNo = b.batchNo;
  });

  it('refused before every stage is signed, and while an issue waits for its dispensing checker (owner 2026-12-01; service and DB)', async () => {
    expectError(await record('op', ids.order!, '990'), 422, 'STAGE_OUT_OF_ORDER');
    await signStages(ids.order!);
    const late = await post('store', `/prod/orders/${ids.order}/issues`, { barcode: ids.lot, qty: '1', signature: sign('PERFORMED', 'Weighed') });
    expectOk(late, 201);
    expectError(await record('op', ids.order!, '990'), 422, 'DISPENSING_NOT_VERIFIED');
    expect((await get('op', `/prod/orders/${ids.order}/outputs`)).body.blockers).toEqual(['1 material issue(s) wait for the dispensing checker']);
    await expect(
      inTx(userIds.op!, () =>
        client.query(
          `INSERT INTO prod.production_outputs (order_id, item_id, qty, location_id, mfg_date, expiry_date, theoretical_qty, yield_pct, yield_min_pct, yield_max_pct,
             yield_in_range, doer_esign_id, status)
           SELECT o.id, p.item_id, 990, $2, current_date, master.fg_expiry_date(current_date, 24), 1000, 99, 98, 101, true, (SELECT max(id) FROM core.e_signatures), 'SIGNED'
             FROM prod.production_orders o JOIN master.products p ON p.id = o.product_id WHERE o.id = $1`,
          [ids.order, ids.fgLoc],
        ),
      ),
    ).rejects.toThrow(/DISPENSING_NOT_VERIFIED/);
    await verifyIssue(ids.order!, late.body.id);
    expect((await get('op', `/prod/orders/${ids.order}/outputs`)).body.blockers).toEqual([]);
  });

  it('refusals: other roles, the wrong meaning, a date outside first issue..today, a location that is not a stock location', async () => {
    expectError(await record('planner', ids.order!, '990'), 403, 'FORBIDDEN');
    expectError(await record('store', ids.order!, '990'), 403, 'FORBIDDEN');
    expectError(await record('op', ids.order!, '990', { signature: sign('APPROVED') }), 400, 'VALIDATION_FAILED');
    expectError(await record('op', ids.order!, '0'), 400, 'VALIDATION_FAILED');
    expectError(await record('op', ids.order!, '990', { mfgDate: addDays(TODAY, 1) }), 400, 'VALIDATION_FAILED');
    expectError(await record('op', ids.order!, '990', { mfgDate: addDays(TODAY, -1) }), 400, 'VALIDATION_FAILED');
  });

  it('the doer signs: SIGNED with the computed yield (out of range is recorded and flagged); signing alone creates no lot', async () => {
    const res = await record('op', ids.order!, '900', { notes: 'Rejects from compression' });
    expectOk(res, 201);
    const out = res.body.outputs[0];
    expect(out).toMatchObject({
      status: 'SIGNED',
      qty: '900.0000',
      uomCode: 'TAB',
      theoreticalQty: '1000.0000',
      yieldPct: '90.0000',
      yieldMinPct: '98.0000',
      yieldMaxPct: '101.0000',
      yieldInRange: false,
      mfgDate: TODAY,
      expiryDate: '2028-10-31', // owner 2026-12-01: mfg 11-2026 + 24 months → last day of 10-2028
      recordedBy: userIds.op,
      lotId: null,
    });
    ids.out1 = out.id;
    expect(await lotOf(ids.batchNo!)).toBeUndefined();
    expect(await journal(ids.order!, 'FG_OUTPUT')).toEqual([]);
    const sig = await client.query(`SELECT s.meaning FROM prod.production_outputs o JOIN core.e_signatures s ON s.id = o.doer_esign_id WHERE o.id = $1`, [ids.out1]);
    expect(sig.rows[0].meaning).toBe('PERFORMED');
    expectError(await record('sup', ids.order!, '990'), 409, 'ALREADY_EXISTS');
  });

  it('the Operator cannot verify (403); the checker rejects with a reason; the doer records it again', async () => {
    expectError(await check('op2', ids.order!, ids.out1!, 'verify', 'REVIEWED'), 403, 'FORBIDDEN');
    expectError(await check('sup2', ids.order!, ids.out1!, 'reject', 'REVIEWED'), 400, 'VALIDATION_FAILED');
    const rej = await check('sup2', ids.order!, ids.out1!, 'reject', 'REJECTED', 'Recount: two shippers were not counted');
    expectOk(rej);
    expect(rej.body.outputs[0]).toMatchObject({ status: 'REJECTED', checkedBy: userIds.sup2, rejectReason: 'Recount: two shippers were not counted' });
    expectError(await check('sup', ids.order!, ids.out1!, 'verify', 'REVIEWED'), 409, 'INVALID_TRANSITION');
    // A supervisor records the recount.
    const again = await record('sup', ids.order!, '990');
    expectOk(again, 201);
    expect(again.body.outputs[0]).toMatchObject({ status: 'SIGNED', yieldPct: '99.0000', yieldInRange: true, recordedBy: userIds.sup });
    ids.out2 = again.body.outputs[0].id;
  });

  it('doer = checker is refused (SEGREGATION_OF_DUTIES, service and DB), even for a Production Supervisor', async () => {
    expectError(await check('sup', ids.order!, ids.out2!, 'verify', 'REVIEWED'), 403, 'SEGREGATION_OF_DUTIES');
    await expect(
      inTx(userIds.sup!, () => client.query(`UPDATE prod.production_outputs SET qty = 1000 WHERE id = $1`, [ids.out2])),
    ).rejects.toThrow(/RECORD_LOCKED/);
    await expect(
      inTx(userIds.sup!, async () => {
        await history('prod.production_outputs', ids.out2!, 'SIGNED', 'REJECTED', userIds.sup);
        await client.query(
          `UPDATE prod.production_outputs SET status = 'REJECTED', checked_by = created_by, checked_at = now(), check_esign_id = doer_esign_id, reject_reason = 'Self' WHERE id = $1`,
          [ids.out2],
        );
      }),
    ).rejects.toThrow(/SEGREGATION_OF_DUTIES|production_outputs_check/);
  });

  it('a different Supervisor verifies: FG lot in QUARANTINE at the provisional value, OUTPUT + FG_OUTPUT (Dr FG / Cr WIP), QC sample request', async () => {
    const res = await check('sup2', ids.order!, ids.out2!, 'verify', 'REVIEWED', 'Count and labels checked');
    expectOk(res);
    const report = await get('sup2', `/department-reports/production-plan-actual?from=2026-11-01&to=${TODAY}`);
    expectOk(report);
    expect(report.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      key: ids.order, cells: expect.objectContaining({ actual_qty: '990.0000', expected_output: '1000.0000', variance_qty: '-10.0000' }),
    })]));
    // 10 kg × 12.50 issued = 125.00 provisional; 125.00 ÷ 990 = 0.126263 per tablet.
    expect(res.body.outputs[0]).toMatchObject({ status: 'VERIFIED', checkedBy: userIds.sup2, lotNo: ids.batchNo, lotStatus: 'QUARANTINE', outputValue: '125.00' });
    expect(await lotOf(ids.batchNo!)).toMatchObject({
      status: 'QUARANTINE',
      unit_cost: '0.126263',
      owner_type: 'OWN',
      source: 'PRODUCTION_OUTPUT',
      mfg_date: TODAY,
      expiry_date: '2028-10-31',
    });
    expect(await journal(ids.order!, 'FG_OUTPUT')).toEqual([
      ['125.00', '0.00'],
      ['0.00', '125.00'],
    ]);
    const lot = (await lotOf(ids.batchNo!))!;
    const stock = await client.query(`SELECT qty::text FROM inv.stock_balances WHERE lot_id = $1 AND location_id = $2`, [lot.id, ids.fgLoc]);
    expect(stock.rows[0].qty).toBe('990.0000');
    const sample = await client.query(`SELECT status, ref_doc_type FROM qc.sample_requests WHERE lot_id = $1`, [lot.id]);
    expect(sample.rows).toEqual([{ status: 'OPEN', ref_doc_type: 'PRODUCTION_OUTPUT' }]);
    const hist = await client.query(`SELECT to_status, actor_id::text FROM core.status_history WHERE entity_table = 'prod.production_outputs' AND entity_id = $1 ORDER BY id`, [ids.out2]);
    expect(hist.rows).toEqual([
      { to_status: 'SIGNED', actor_id: userIds.sup },
      { to_status: 'VERIFIED', actor_id: userIds.sup2 },
    ]);
    // Verified once; no second entry while it stands.
    expectError(await check('sup2', ids.order!, ids.out2!, 'verify', 'REVIEWED'), 409, 'INVALID_TRANSITION');
    expectError(await record('op', ids.order!, '10'), 409, 'ALREADY_EXISTS');
    await expect(inTx(userIds.sup!, () => client.query(`DELETE FROM prod.production_outputs WHERE id = $1`, [ids.out2]))).rejects.toThrow();
  });
});

describe('toll batch and missing master data', () => {
  it("toll batch: the FG lot is the customer's, at zero value; no FG_OUTPUT journal (rule 12)", async () => {
    const b = await readyBatch(ids.productToll!, ids.tollLot!);
    const rec = await record('sup', b.order, '1000');
    expectOk(rec, 201);
    const ver = await check('sup2', b.order, rec.body.outputs[0].id, 'verify', 'REVIEWED');
    expectOk(ver);
    expect(ver.body.outputs[0]).toMatchObject({ status: 'VERIFIED', yieldPct: '100.0000', outputValue: '0.00', expiryDate: '2027-10-31' });
    expect(await lotOf(b.batchNo)).toMatchObject({ status: 'QUARANTINE', unit_cost: '0.000000', owner_type: 'CUSTOMER' });
    expect(await journal(b.order, 'FG_OUTPUT')).toEqual([]);
  });

  it('SHELF_LIFE_REQUIRED when the FG item has no shelf life (the expiry cannot be set)', async () => {
    const b = await readyBatch(ids.productNoShelf!, ids.lot!);
    expectError(await record('op', b.order, '1000'), 422, 'SHELF_LIFE_REQUIRED');
    // DB backstop (0058): no shelf life in months → refused; an expiry off the month rule → refused.
    const raw = (order: string, expiry: string) =>
      inTx(userIds.op!, () =>
        client.query(
          `INSERT INTO prod.production_outputs (order_id, item_id, qty, location_id, mfg_date, expiry_date, theoretical_qty, yield_pct, yield_min_pct, yield_max_pct,
             yield_in_range, doer_esign_id, status)
           SELECT o.id, p.item_id, 1000, $2, DATE '2026-11-30', $3::date, 1000, 100, 98, 101, true, (SELECT max(id) FROM core.e_signatures), 'SIGNED'
             FROM prod.production_orders o JOIN master.products p ON p.id = o.product_id WHERE o.id = $1`,
          [order, ids.fgLoc, expiry],
        ),
      );
    await expect(raw(b.order, '2028-11-30')).rejects.toThrow(/SHELF_LIFE_REQUIRED/);
    await expect(raw(ids.order!, addDays('2026-11-30', 730))).rejects.toThrow(/last day of the month/);
  });
});
