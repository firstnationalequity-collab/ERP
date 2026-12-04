// Printed packaging reconciliation (owner 2026-12-04, PRD-06; 0093): for each printed PM line, issued = used +
// destroyed + returned within prod.packaging.tolerance_pct of the issued quantity; outside it an OPEN deviation of the
// batch is named; the output is verified only once every printed item issued is reconciled against its current issues
// and returns. HTTP happy paths and every refusal; DB backstops with raw SQL.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreateItemRequest } from '@albert/shared';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { type Actor } from '../../../core/transition/transition';
import { createLot, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { packagingSubject, withinTolerance } from '../packaging.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;

type Body = Record<string, unknown>;
interface Line {
  itemId: string;
  itemCode: string;
  issuedQty: string;
  returnedQty: string;
  needsReconciliation: boolean;
  latest: { usedQty: string; destroyedQty: string; differenceQty: string; withinTolerance: boolean; deviationDocNo: string | null } | null;
}
const call = (method: 'get' | 'post' | 'put', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const sign = (meaning: string, reason = 'Counted') => ({ password: TEST_PASSWORD, meaning, reason });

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
async function dbError(userId: string, work: () => Promise<unknown>): Promise<string> {
  try {
    await inTx(userId, work);
  } catch (err) {
    return (err as Error).message;
  }
  return 'no error';
}
const setTolerance = (pct: string) =>
  inTx('1', () => client.query(`INSERT INTO core.settings (key, value) VALUES ('prod.packaging.tolerance_pct', $1::jsonb) ON CONFLICT (company_id, key) DO UPDATE SET value = $1::jsonb`, [pct]));

async function item(code: string, type: string, baseUom: string, shelfLifeMonths: number | null = null, printed = false): Promise<string> {
  const id = await inTx(userIds.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required, shelf_life_months, is_printed) VALUES ($1, $1, $2, $3, $4, 'DRAFT', false, $5, $6) RETURNING id`,
      [code, type, ids.cat, baseUom, shelfLifeMonths, printed],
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

async function receive(itemId: string, qty: string): Promise<string> {
  const lotNo = `PKG-${++seq}`;
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds.store!));
  const store: Actor = { userId: userIds.store!, companyId: '1', permissions: new Set(keys) };
  await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, store, { source: 'GRN', itemId, lotNo, unitCost: '2', expiryDate: addDays(TODAY, 700) });
    await postMovement(tx, store, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
  });
  return lotNo;
}

/** An IN_PROCESS batch: excipient, 1000 labels (printed) and 100 cartons (not printed) issued and verified, stages signed, output recorded. */
async function batch(): Promise<{ order: string; output: string }> {
  const o = await post('planner', '/prod/orders', { productId: ids.product, plannedDate: TODAY, batchSize: '1000' });
  expectOk(o, 201);
  expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
  for (const [lot, qty] of [[ids.excLot, '10'], [ids.labelLot, '1000'], [ids.cartonLot, '100']] as const) {
    const iss = await post('store', `/prod/orders/${o.body.id}/issues`, { barcode: lot, qty, signature: sign('PERFORMED', 'Weighed') });
    expectOk(iss, 201);
    expectOk(await post('op2', `/prod/orders/${o.body.id}/issues/${iss.body.id}/verify`, { signature: sign('REVIEWED', 'Checked') }));
  }
  for (const s of (await get('op', `/prod/orders/${o.body.id}/stages`)).body.stages as Body[]) {
    expectOk(await post('op', `/prod/orders/${o.body.id}/stages/${s.id}/sign`, { productionLineId: ids.line, machineHours: '1', labourHours: '1', signature: sign('PERFORMED') }));
  }
  const out = await post('op', `/prod/orders/${o.body.id}/outputs`, { qty: '1000', locationId: ids.fgLoc, signature: sign('PERFORMED', 'Counted at packing') });
  expectOk(out, 201);
  return { order: o.body.id as string, output: (out.body.outputs as Body[])[0]!.id as string };
}
const linesOf = async (order: string) => (await get('op', `/prod/orders/${order}/packaging`)).body as { tolerancePct: string; lines: Line[] };
const reconcile = (order: string, used: string, destroyed: string, over: Body = {}) =>
  post('op', `/prod/orders/${order}/packaging`, { itemId: ids.label, usedQty: used, destroyedQty: destroyed, signature: sign('PERFORMED'), ...over });
const verifyOutput = (order: string, output: string) => post('sup2', `/prod/orders/${order}/outputs/${output}/verify`, { signature: sign('REVIEWED', 'Count checked') });
const returnLabels = (order: string, qty: string) =>
  post('store', `/prod/orders/${order}/returns`, { barcode: ids.labelLot, qty, locationId: ids.loc, reason: 'Unused labels back to store' });
const deviation = async (order: string) => {
  const d = await post('pdm', '/qa/deviations', { orderId: order, category: 'MATERIAL', description: 'Printed labels do not reconcile' });
  expectOk(d, 201);
  return d.body as { id: string; docNo: string };
};

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  const people: [string, string[]][] = [
    ['planner', ['PLANNER']],
    ['op', ['PRODUCTION_OPERATOR']],
    ['op2', ['PRODUCTION_OPERATOR']],
    ['sup2', ['PRODUCTION_SUPERVISOR']],
    ['pdm', ['PRODUCTION_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `pkg_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `pkg_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.pcs = await one(`INSERT INTO master.uoms (code, name) VALUES ('PCS', 'Pieces') RETURNING id`);
    ids.cat = await one(mappedCategorySql('GEN', 'General'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'RM1', 'RM bay') RETURNING id`, [wh]);
    ids.fgLoc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'FGQ', 'FG quarantine') RETURNING id`, [wh]);
  });
  const line = await post('pdm', '/master/production-lines', { code: 'PACK-1', name: 'Packing 1' });
  expectOk(line, 201);
  ids.line = line.body.id;
  ids.exc = await item('EXC-PKG', 'EXCIPIENT', ids.kg!);
  ids.label = await item('LBL-PKG', 'PM', ids.pcs!, null, true);
  ids.carton = await item('CTN-PKG', 'PM', ids.pcs!);
  const fg = await item('FG-PKG', 'FG', ids.tab!, 24);
  ids.product = await inTx('1', () => one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [fg]));
  const f = await post('pdm', '/master/formulas', { productId: ids.product, batchSize: '1000', batchUomId: ids.tab, yieldMinPct: '98', yieldMaxPct: '101' });
  expectOk(f, 201);
  expectOk(
    await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, {
      lines: [
        { itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg },
        { itemId: ids.label, qtyPerBatch: '1000', uomId: ids.pcs },
        { itemId: ids.carton, qtyPerBatch: '100', uomId: ids.pcs },
      ],
    }),
  );
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/stages`, { stages: [{ name: 'Packing', lineClearanceRequired: false, ipcRequired: false }] }));
  const sub = await post('pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await post('qam', `/core/approvals/${sub.body.approvalId}/approve`, { signature: sign('APPROVED', 'Formula checked') }));
  ids.excLot = await receive(ids.exc!, '500');
  ids.labelLot = await receive(ids.label!, '20000');
  ids.cartonLot = await receive(ids.carton!, '2000');
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('printed flag on PM items (0093)', () => {
  it('is for PM items only and, after DRAFT, changes only with the QA countersign', async () => {
    expect(CreateItemRequest.safeParse({ code: 'RM-X', name: 'Raw', type: 'RM', baseUomId: '1', categoryId: '1', isPrinted: true }).success).toBe(false);
    expect(CreateItemRequest.safeParse({ code: 'PM-X', name: 'Label', type: 'PM', baseUomId: '1', categoryId: '1', isPrinted: true }).success).toBe(true);
    expect(await dbError(userIds.wm!, () => client.query(`UPDATE master.items SET is_printed = true WHERE id = $1`, [ids.exc]))).toMatch(/items_printed_pm/);
    expect(await dbError(userIds.wm!, () => client.query(`UPDATE master.items SET is_printed = false WHERE id = $1`, [ids.label]))).toMatch(/^COUNTERSIGN_REQUIRED/);
  });
});

describe('printed packaging reconciliation (0093)', () => {
  it('tolerance arithmetic and the signed subject', () => {
    expect(withinTolerance('1000.0000', '10.0000', '1')).toBe(true);
    expect(withinTolerance('1000.0000', '-10.0001', '1')).toBe(false);
    expect(withinTolerance('1000.0000', '0.0000', '0')).toBe(true);
    expect(withinTolerance('1000.0000', '0.0001', '0')).toBe(false);
    expect(packagingSubject('3', '4', '950', '5.5', null)).toBe('PACKAGING_RECONCILIATION:3:4:950.0000:5.5000:');
  });

  it('gates output verification; must reconcile exactly at 0 % unless a deviation is named; a late return reopens it; closed once the output is verified', async () => {
    await setTolerance('0');
    const { order, output } = await batch();
    const other = await batch();
    expectError(await verifyOutput(order, output), 422, 'PACKAGING_NOT_RECONCILED');

    expectOk(await returnLabels(order, '30'), 201);
    const before = await linesOf(order);
    expect(before.tolerancePct).toBe('0.0000');
    expect(before.lines.map((l) => [l.itemCode, l.issuedQty, l.returnedQty, l.needsReconciliation, l.latest])).toEqual([['LBL-PKG', '1000.0000', '30.0000', true, null]]);

    expectError(await reconcile(order, '965', '5', { itemId: ids.carton }), 400, 'VALIDATION_FAILED');
    expectError(await reconcile(order, '960', 'x'), 400, 'VALIDATION_FAILED');
    expectError(await reconcile(order, '960', '5'), 422, 'DEVIATION_REQUIRED');
    const otherDev = await deviation(other.order);
    expectError(await reconcile(order, '960', '5', { deviationId: otherDev.id }), 422, 'DEVIATION_NOT_OPEN');
    const dev = await deviation(order);
    expectError(await reconcile(order, '965', '5', { deviationId: dev.id }), 400, 'VALIDATION_FAILED');

    // Out of tolerance with an OPEN deviation of the batch: recorded and flagged.
    expectOk(await reconcile(order, '960', '5', { deviationId: dev.id }), 201);
    let [label] = (await linesOf(order)).lines;
    expect(label!.latest).toMatchObject({ usedQty: '960.0000', destroyedQty: '5.0000', differenceQty: '5.0000', withinTolerance: false, deviationDocNo: dev.docNo });
    expect(label!.needsReconciliation).toBe(false);

    // A late return changes what was issued net: the reconciliation is stale and the output waits again.
    expectOk(await returnLabels(order, '5'), 201);
    expect((await linesOf(order)).lines[0]!.needsReconciliation).toBe(true);
    expectError(await verifyOutput(order, output), 422, 'PACKAGING_NOT_RECONCILED');
    expectOk(await reconcile(order, '960', '5'), 201);
    [label] = (await linesOf(order)).lines;
    expect(label!.latest).toMatchObject({ differenceQty: '0.0000', withinTolerance: true, deviationDocNo: null });

    expectOk(await verifyOutput(order, output));
    expectError(await reconcile(order, '960', '5'), 409, 'RECORD_LOCKED');
  });

  it('within the tolerance setting no deviation is needed', async () => {
    await setTolerance('1');
    const { order, output } = await batch();
    expectOk(await reconcile(order, '985', '5'), 201);
    expect((await linesOf(order)).lines[0]!.latest).toMatchObject({ differenceQty: '10.0000', withinTolerance: true });
    expectError(await reconcile(order, '984', '5'), 422, 'DEVIATION_REQUIRED');
    expectOk(await verifyOutput(order, output));
    await setTolerance('0');
  });

  it('DB: append-only; issued / returned / tolerance / flag must match; out of tolerance names an OPEN deviation of the batch; the output gate', async () => {
    const { order } = await batch();
    const esign = (await client.query<{ id: string }>(`SELECT id FROM core.e_signatures ORDER BY id DESC LIMIT 1`)).rows[0]!.id;
    const insert = (issued: string, used: string, destroyed: string, diff: string, within: boolean, deviationId: string | null = null, tol = '0') =>
      client.query(
        `INSERT INTO prod.packaging_reconciliations (order_id, item_id, issued_qty, returned_qty, used_qty, destroyed_qty, difference_qty, tolerance_pct, within_tolerance, deviation_id, esign_id)
         VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9, $10)`,
        [order, ids.label, issued, used, destroyed, diff, tol, within, deviationId, esign],
      );
    expect(await dbError('1', () => client.query(`SELECT prod.assert_packaging_reconciled($1)`, [order]))).toMatch(/^PACKAGING_NOT_RECONCILED/);
    expect(await dbError(userIds.op!, () => insert('999', '999', '0', '0', true))).toMatch(/^VALIDATION_FAILED/);
    expect(await dbError(userIds.op!, () => insert('1000', '990', '0', '10', true, null, '1'))).toMatch(/^VALIDATION_FAILED/);
    expect(await dbError(userIds.op!, () => insert('1000', '990', '0', '0', true))).toMatch(/check constraint/);
    expect(await dbError(userIds.op!, () => insert('1000', '990', '0', '10', true))).toMatch(/check constraint/);
    expect(await dbError(userIds.op!, () => insert('1000', '990', '0', '10', false))).toMatch(/check constraint/);
    const otherDev = await deviation((await batch()).order);
    expect(await dbError(userIds.op!, () => insert('1000', '990', '0', '10', false, otherDev.id))).toMatch(/^DEVIATION_NOT_OPEN/);
    await inTx(userIds.op!, () => insert('1000', '1000', '0', '0', true));
    await inTx('1', () => client.query(`SELECT prod.assert_packaging_reconciled($1)`, [order]));
    expect(await dbError('1', () => client.query(`UPDATE prod.packaging_reconciliations SET used_qty = 1 WHERE order_id = $1`, [order]))).not.toBe('no error');
    expect(await dbError('1', () => client.query(`DELETE FROM prod.packaging_reconciliations WHERE order_id = $1`, [order]))).not.toBe('no error');
    // Only printed PM items of the batch.
    expect(
      await dbError(userIds.op!, () =>
        client.query(
          `INSERT INTO prod.packaging_reconciliations (order_id, item_id, issued_qty, returned_qty, used_qty, destroyed_qty, difference_qty, tolerance_pct, within_tolerance, esign_id)
           VALUES ($1, $2, 100, 0, 100, 0, 0, 0, true, $3)`,
          [order, ids.carton, esign],
        ),
      ),
    ).toMatch(/^VALIDATION_FAILED/);
  });
});
