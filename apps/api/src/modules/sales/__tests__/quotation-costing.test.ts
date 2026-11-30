// Quotation costing (0048; owner request 30-11-2026):
//   1. RM / PM per 1,000 pre-filled from the APPROVED formula × each material's latest lot's actual unit cost (landed cost included, owner 30-11)
//      (engines/costing, read-only); Sales may override; the line stores source + computed value; a material with
//      no receipt cost leaves its bucket blank and marked.
//   2. A line priced below its cost sheet adds the Finance Manager step (QUOTATION_BELOW_COST), whatever the band.
// Happy paths and every refusal through HTTP; DB backstops with raw SQL.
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
import { createLot, postMovement, reverseMovements } from '../../../engines/inventory';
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
const sig = (meaning: 'APPROVED' | 'REJECTED', reason = 'Reviewed the cost sheet') => ({ password: TEST_PASSWORD, meaning, reason });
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

function periodOf(date: string) {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const fyStart = m >= 7 ? y : y - 1;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const name = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return { fy: `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, no: ((m + 5) % 12) + 1, name: `${name}-${y}`, start: `${date.slice(0, 7)}-01`, end };
}

/** An ACTIVE item (drafted by the Warehouse Manager, activated by the QA Manager). */
async function item(code: string, type: string, baseUom: string, category: string): Promise<string> {
  const id = await inTx(userIds.wm!, async () => {
    const i = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, $2, $3, $4, 'DRAFT') RETURNING id`, [
      code,
      type,
      category,
      baseUom,
    ]);
    await history('master.items', i, null, 'DRAFT', userIds.wm);
    return i;
  });
  await inTx(userIds.qam!, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', userIds.qam);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** A posted GRN receipt of `qty` base units at `unitCost` per base unit; returns the movement id. */
async function receive(itemId: string, unitCost: string, qty = '100', date = TODAY): Promise<string> {
  return withTransaction({ userId: actors.store!.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, actors.store!, { source: 'GRN', itemId, lotNo: `QC-${++seq}`, unitCost, expiryDate: day(700) });
    const m = await postMovement(tx, actors.store!, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date, refDocType: 'GRN', refDocId: String(seq) });
    return m.id;
  });
}

/** Product formula drafted by the Production Manager, approved by the QA Manager. */
async function approvedFormula(productId: string, batchSize: string, lines: Body[]): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize, batchUomId: ids.tab });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines }));
  const sub = await post('pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await approve(sub.body.approvalId, 'qam'));
  return f.body.id as string;
}

const sheet = (over: Body = {}) => ({ rmCost: '0', pmCost: '0', conversionCost: '300', overheadCost: '100', margin: '1000', ...over });
const line = (over: Body = {}) => ({ itemId: ids.fg, uomId: ids.tab, qty: '10000', unitPrice: '2.20', costSheet: sheet(), ...over });
const quote = (over: Body = {}) => ({ customerId: ids.cust, validUntil: day(20), lines: [line()], ...over });
const steps = async (approvalId: string) =>
  ((await get('sm', `/core/approvals/${approvalId}`)).body.steps as Body[]).map((s) => [s.stepNo, s.roleCode, s.status]);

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
    ['pdm', ['PRODUCTION_MANAGER']],
    ['store', ['STOREKEEPER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `qc_${name}`, roleCodes: roles });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds[name]!));
    actors[name] = { userId: userIds[name]!, companyId: '1', permissions: new Set(keys) };
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `qc_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }

  await inTx('1', async () => {
    for (const [key, code] of [['tab', 'TAB'], ['pack', 'PACK10'], ['kg', 'KG'], ['g', 'G'], ['pcs', 'PCS']] as const) {
      ids[key] = await one(`INSERT INTO master.uoms (code, name) VALUES ($1, $1) RETURNING id`, [code]);
    }
    ids.cat = await one(`INSERT INTO master.item_categories (code, name) VALUES ('GEN', 'General') RETURNING id`);
    ids.cust = await one(`INSERT INTO master.customers (code, name, ntn, status) VALUES ('CITY', 'City Pharmacy', '1234567', 'ACTIVE') RETURNING id`);
    await history('master.customers', ids.cust!, null, 'ACTIVE');
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('RMS', 'RM store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'Q1', 'Quarantine 1') RETURNING id`, [wh]);
    // 1 kg = 1000 g (general).
    await client.query(`INSERT INTO master.uom_conversions (from_uom_id, to_uom_id, factor) VALUES ($1, $2, 1000)`, [ids.kg, ids.g]);
  });
  const p = periodOf(TODAY);
  await inTx(userIds.fm!, async () => {
    const id = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [p.fy, p.no, p.name, p.start, p.end],
    );
    await history('core.fiscal_periods', id, null, 'OPEN', userIds.fm);
  });

  ids.fg = await item('FG-COST', 'FG', ids.tab!, ids.cat!);
  ids.fgGap = await item('FG-GAP', 'FG', ids.tab!, ids.cat!);
  ids.fgNone = await item('FG-NOFORMULA', 'FG', ids.tab!, ids.cat!);
  ids.api = await item('API-X', 'API', ids.kg!, ids.cat!);
  ids.exc = await item('EXC-Y', 'EXCIPIENT', ids.kg!, ids.cat!);
  ids.blister = await item('PM-BLISTER', 'PM', ids.pcs!, ids.cat!);
  ids.carton = await item('PM-CARTON', 'PM', ids.pcs!, ids.cat!);
  await inTx('1', async () => {
    ids.product = await one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [ids.fg]);
    ids.productGap = await one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [ids.fgGap]);
    await client.query(`INSERT INTO master.products (item_id) VALUES ($1)`, [ids.fgNone]);
    // 1 pack = 10 tablets for FG-COST.
    await client.query(`INSERT INTO master.uom_conversions (item_id, from_uom_id, to_uom_id, factor) VALUES ($1, $2, $3, 10)`, [ids.fg, ids.pack, ids.tab]);
  });

  // FG-COST: batch of 100,000 tablets = 50 kg API-X + 30,000 g EXC-Y (filler) + 10,000 blisters.
  ids.formula = await approvedFormula(ids.product!, '100000', [
    { itemId: ids.api, qtyPerBatch: '50', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
    { itemId: ids.exc, qtyPerBatch: '30000', uomId: ids.g, isFiller: true },
    { itemId: ids.blister, qtyPerBatch: '10000', uomId: ids.pcs },
  ]);
  // FG-GAP: the carton was never received.
  await approvedFormula(ids.productGap!, '100000', [
    { itemId: ids.exc, qtyPerBatch: '20', uomId: ids.kg },
    { itemId: ids.carton, qtyPerBatch: '1000', uomId: ids.pcs },
  ]);

  // Receipts: API-X 1,000/kg then 1,200/kg (latest); a later 5,000/kg receipt is reversed and does not count.
  await receive(ids.api!, '1000');
  await receive(ids.api!, '1200');
  const wrong = await receive(ids.api!, '5000');
  await withTransaction({ userId: actors.store!.userId, companyId: '1' }, (tx) =>
    reverseMovements(tx, actors.store!, { movementIds: [wrong], date: TODAY, refDocType: 'GRN', refDocId: '999' }),
  );
  await receive(ids.exc!, '200');
  await receive(ids.blister!, '2');

  // FG-COST trade price 1.20 per tablet (below its cost of 1.26), approved by a second Sales Manager.
  const pl = await post('sm', '/master/price-lists', { code: 'TP', name: 'Trade price', validFrom: TODAY });
  expectOk(pl, 201);
  expectOk(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId: ids.fg, uomId: ids.tab, unitPrice: '1.20' }), 201);
  const sub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
  expectOk(sub);
  expectOk(await approve(sub.body.approvalId, 'sm2'));
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('formula cost (engines/costing, read-only)', () => {
  it('RM and PM per 1,000 from the approved formula × each material’s latest posted receipt cost', async () => {
    const res = await get('se', `/sales/formula-cost?itemId=${ids.fg}&uomId=${ids.tab}`);
    expectOk(res);
    // Per 1,000 tablets: API 0.5 kg × 1,200 = 600; EXC 0.3 kg × 200 = 60 → RM 660. Blisters 100 × 2 = 200 → PM.
    expect(res.body).toMatchObject({ formulaId: ids.formula, formulaVersion: 1, rmCost: '660.00', pmCost: '200.00', gaps: [] });
    expect(res.body.materials).toEqual([
      expect.objectContaining({ itemCode: 'API-X', bucket: 'RM', qtyPer1000: '0.500000', baseUomCode: 'KG', unitCost: '1200.000000', receiptUnitCost: '1200.000000', receiptDate: TODAY, cost: '600.00' }),
      expect.objectContaining({ itemCode: 'EXC-Y', bucket: 'RM', qtyPer1000: '0.300000', unitCost: '200.000000', cost: '60.00' }),
      expect.objectContaining({ itemCode: 'PM-BLISTER', bucket: 'PM', qtyPer1000: '100.000000', unitCost: '2.000000', cost: '200.00' }),
    ]);
    // Per 1,000 packs of 10.
    expect((await get('se', `/sales/formula-cost?itemId=${ids.fg}&uomId=${ids.pack}`)).body).toMatchObject({ rmCost: '6600.00', pmCost: '2000.00' });
  });

  it('leaves a bucket blank and marks why', async () => {
    const gap = (await get('se', `/sales/formula-cost?itemId=${ids.fgGap}&uomId=${ids.tab}`)).body;
    expect(gap).toMatchObject({ rmCost: '40.00', pmCost: null, gaps: [{ code: 'NO_RECEIPT_COST', bucket: 'PM', itemId: ids.carton, itemCode: 'PM-CARTON' }] });
    expect(gap.materials[1]).toMatchObject({ itemCode: 'PM-CARTON', unitCost: null, cost: null });
    expect((await get('se', `/sales/formula-cost?itemId=${ids.fgNone}&uomId=${ids.tab}`)).body).toMatchObject({
      formulaId: null,
      rmCost: null,
      pmCost: null,
      gaps: [{ code: 'NO_APPROVED_FORMULA' }],
    });
    expect((await get('se', `/sales/formula-cost?itemId=${ids.fg}&uomId=${ids.tab}&currency=USD`)).body).toMatchObject({
      rmCost: null,
      gaps: [{ code: 'CURRENCY_NOT_PKR' }],
    });
    expectError(await get('se', `/sales/formula-cost?itemId=${ids.fg}&uomId=${ids.kg}`), 400, 'VALIDATION_FAILED'); // not a sales unit
    expectError(await get('se', `/sales/formula-cost?itemId=${ids.api}&uomId=${ids.kg}`), 400, 'VALIDATION_FAILED'); // not a product
    expectError(await get('wm', `/sales/formula-cost?itemId=${ids.fg}&uomId=${ids.tab}`), 403, 'FORBIDDEN');
  });
});

describe('quotation lines keep the source and the computed formula cost', () => {
  it('FORMULA_COST takes the server’s figure; MANUAL keeps the override next to the computed value', async () => {
    const res = await post('se', '/sales/quotations', quote({
      lines: [
        line({ costSheet: sheet({ rmCost: '1', pmCost: '1', rmSource: 'FORMULA_COST', pmSource: 'FORMULA_COST' }) }),
        line({ costSheet: sheet({ rmCost: '700', pmCost: '150' }) }), // manual (default)
      ],
    }));
    expectOk(res, 201);
    ids.q1 = res.body.id;
    expect(res.body.lines[0]).toMatchObject({
      costSheet: { rmCost: '660.00', pmCost: '200.00', rmSource: 'FORMULA_COST', pmSource: 'FORMULA_COST' },
      rmFormulaCost: '660.00',
      pmFormulaCost: '200.00',
      formulaId: ids.formula,
      costGaps: [],
      costPer1000: '1260.00',
      belowCost: false,
    });
    expect(res.body.lines[1]).toMatchObject({
      costSheet: { rmCost: '700.00', pmCost: '150.00', rmSource: 'MANUAL', pmSource: 'MANUAL' },
      rmFormulaCost: '660.00',
      pmFormulaCost: '200.00',
    });
  });

  it('refuses FORMULA_COST when the formula cannot price the bucket; MANUAL is stored with the gap marked', async () => {
    expectError(
      await post('se', '/sales/quotations', quote({ lines: [line({ itemId: ids.fgGap, costSheet: sheet({ pmSource: 'FORMULA_COST' }) })] })),
      422,
      'FORMULA_COST_UNAVAILABLE',
    );
    expectError(
      await post('se', '/sales/quotations', quote({ lines: [line({ itemId: ids.fgNone, costSheet: sheet({ rmSource: 'FORMULA_COST' }) })] })),
      422,
      'FORMULA_COST_UNAVAILABLE',
    );
    const ok = await post('se', '/sales/quotations', quote({ lines: [line({ itemId: ids.fgGap, costSheet: sheet({ rmSource: 'FORMULA_COST', pmCost: '90' }) })] }));
    expectOk(ok, 201);
    expect(ok.body.lines[0]).toMatchObject({
      costSheet: { rmCost: '40.00', pmCost: '90.00', rmSource: 'FORMULA_COST', pmSource: 'MANUAL' },
      rmFormulaCost: '40.00',
      pmFormulaCost: null,
      costGaps: [{ code: 'NO_RECEIPT_COST', bucket: 'PM', itemCode: 'PM-CARTON' }],
    });
  });

  it('re-costs a FORMULA_COST line on submit (a newer receipt), never a MANUAL one', async () => {
    await receive(ids.exc!, '300'); // EXC-Y now 300/kg: RM = 600 + 90 = 690
    const sub = await post('se', `/sales/quotations/${ids.q1}/submit`);
    expectOk(sub);
    expect(sub.body.lines[0]).toMatchObject({ costSheet: { rmCost: '690.00', rmSource: 'FORMULA_COST' }, rmFormulaCost: '690.00' });
    expect(sub.body.lines[1]).toMatchObject({ costSheet: { rmCost: '700.00', rmSource: 'MANUAL' }, rmFormulaCost: '690.00' });
  });

  it('the database keeps a FORMULA_COST amount equal to its computed value', async () => {
    const draft = (await post('se', '/sales/quotations', quote({ lines: [line({ costSheet: sheet({ rmSource: 'FORMULA_COST' }) })] }))).body as Body;
    const lineId = (draft.lines as Body[])[0]!.id;
    await expect(
      inTx('1', () => client.query(`UPDATE sales.quotation_lines SET rm_cost = 1, sheet_price = round((1 + pm_cost + conversion_cost + overhead_cost + margin) / 1000, 6) WHERE id = $1`, [lineId])),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(inTx('1', () => client.query(`UPDATE sales.quotation_lines SET rm_cost_source = 'ESTIMATE' WHERE id = $1`, [lineId]))).rejects.toMatchObject({
      code: '23514',
    });
    await expect(inTx('1', () => client.query(`UPDATE sales.quotation_lines SET below_cost = true WHERE id = $1`, [lineId]))).rejects.toThrow(/can only be updated to DEFAULT/);
  });
});

describe('a price below the cost sheet adds the Finance Manager, whatever the discount band', () => {
  // Cost per 1,000 = 690 + 200 + 300 + 100 = 1,290 → 1.29 per tablet; list price 1.20.
  const costed = (unitPrice: string) => quote({ lines: [line({ unitPrice, costSheet: sheet({ rmSource: 'FORMULA_COST', pmSource: 'FORMULA_COST' }) })] });

  it('0% discount but below cost: Sales Manager, then Finance Manager', async () => {
    const q = await post('se', '/sales/quotations', costed('1.20'));
    expect(q.body).toMatchObject({ maxDiscountPercent: '0.0000', belowCost: true });
    expect(q.body.lines[0]).toMatchObject({ costPer1000: '1290.00', belowCost: true });
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expect(await steps(sub.body.approvalId)).toEqual([
      [1, 'SALES_MANAGER', 'PENDING'],
      [2, 'FINANCE_MANAGER', 'WAITING'],
    ]);
    expectError(await approve(sub.body.approvalId, 'fm'), 403, 'FORBIDDEN'); // not open yet
    expectOk(await approve(sub.body.approvalId, 'sm'));
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('PENDING_APPROVAL');
    expectOk(await approve(sub.body.approvalId, 'fm'));
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('APPROVED');
  });

  it('the Finance Manager may reject it back to DRAFT; priced at cost it needs the Sales Manager only', async () => {
    const q = await post('se', '/sales/quotations', costed('1.25'));
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(await approve(sub.body.approvalId, 'sm'));
    expectOk(await post('fm', `/core/approvals/${sub.body.approvalId}/reject`, { signature: sig('REJECTED', 'Below material cost') }));
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('DRAFT');
    // 1.29 = cost exactly: not below cost (and above list: no discount).
    const fixed = await patch('se', `/sales/quotations/${q.body.id}`, costed('1.29'));
    expect(fixed.body).toMatchObject({ belowCost: false, maxDiscountPercent: '0.0000' });
    const again = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expect(await steps(again.body.approvalId)).toEqual([[1, 'SALES_MANAGER', 'PENDING']]);
    expectOk(await approve(again.body.approvalId, 'sm2'));
  });

  it('above 5% and below cost: the Finance Manager appears once', async () => {
    const q = await post('se', '/sales/quotations', costed('1.00')); // 16.67% off list, below cost
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expect(await steps(sub.body.approvalId)).toEqual([
      [1, 'SALES_MANAGER', 'PENDING'],
      [2, 'FINANCE_MANAGER', 'WAITING'],
    ]);
  });

  it('the database refuses APPROVED without the below-cost step', async () => {
    const q = await post('se', '/sales/quotations', costed('1.20'));
    const sub = await post('se', `/sales/quotations/${q.body.id}/submit`);
    expectOk(await approve(sub.body.approvalId, 'sm'));
    // Close the approval without its Finance Manager step, then try to approve the quotation directly.
    await expect(
      inTx('1', async () => {
        await history('core.approvals', sub.body.approvalId, 'PENDING', 'APPROVED');
        await client.query(`UPDATE core.approvals SET status = 'APPROVED', decided_at = now() WHERE id = $1`, [sub.body.approvalId]);
        await history('sales.quotations', q.body.id, 'PENDING_APPROVAL', 'APPROVED');
        await client.query(`UPDATE sales.quotations SET status = 'APPROVED' WHERE id = $1`, [q.body.id]);
      }),
    ).rejects.toThrow(/BELOW_COST_APPROVAL_REQUIRED/);
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('PENDING_APPROVAL');
  });

  // Last test of the file: a replaced rule set is never reactivated, so the rule stays off (each file gets a fresh DB).
  it('without a QUOTATION_BELOW_COST rule a below-cost quotation cannot be submitted', async () => {
    const q = await post('se', '/sales/quotations', costed('1.20'));
    await inTx('1', () => client.query(`UPDATE core.approval_rules SET is_active = false WHERE doc_type = 'QUOTATION_BELOW_COST'`));
    expectError(await post('se', `/sales/quotations/${q.body.id}/submit`), 422, 'APPROVAL_RULE_MISSING');
    expect((await get('se', `/sales/quotations/${q.body.id}`)).body.status).toBe('DRAFT');
    // A quotation at or above cost does not need it.
    const atCost = await post('se', '/sales/quotations', costed('1.29'));
    expectOk(await post('se', `/sales/quotations/${atCost.body.id}/submit`));
  });
});
