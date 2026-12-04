// IPC results against limits (owner 2026-12-04, PRD-05; 0092): checks with numeric limits on a formula stage, edited
// while DRAFT and copied to new versions; at stage sign-off one result per check, flagged against its inclusive limits;
// a result outside its limits needs an OPEN deviation of the batch before the stage is signed. HTTP happy paths and
// every refusal; DB backstops with raw SQL.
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
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { stageSubject, withinLimits } from '../stages.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;

type Body = Record<string, unknown>;
interface Check {
  id: string;
  name: string;
}
interface Stage {
  id: string;
  stageNo: number;
  status: string;
  ipcChecks: Check[];
  ipcResults: { checkId: string; value: string; withinLimits: boolean }[];
  ipcDeviationId: string | null;
  ipcDeviationDocNo: string | null;
}
const call = (method: 'get' | 'post' | 'put', who: string, url: string, body?: unknown) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body === undefined ? req : req.send(body as object);
};
const get = (who: string, url: string) => call('get', who, url);
const post = (who: string, url: string, body: unknown = {}) => call('post', who, url, body);
const sign = (meaning: string, reason = 'Checked') => ({ password: TEST_PASSWORD, meaning, reason });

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

async function receive(itemId: string, qty: string): Promise<string> {
  const lotNo = `IPC-${++seq}`;
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds.store!));
  const store: Actor = { userId: userIds.store!, companyId: '1', permissions: new Set(keys) };
  await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, store, { source: 'GRN', itemId, lotNo, unitCost: '12.5', expiryDate: addDays(TODAY, 700) });
    await postMovement(tx, store, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
  });
  return lotNo;
}

const ROUTING: Body[] = [
  {
    name: 'Granulation',
    lineClearanceRequired: false,
    ipcRequired: false,
    ipcChecks: [
      { name: 'LOD', unit: '%', upperLimit: '2.0' },
      { name: 'Hardness', unit: 'kp', lowerLimit: '4', upperLimit: '8' },
    ],
  },
  { name: 'Packing', lineClearanceRequired: false, ipcRequired: false },
];

async function draftFormula(productId: string): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize: '1000', batchUomId: ids.tab, yieldMinPct: '90', yieldMaxPct: '101' });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines: [{ itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg }] }));
  return f.body.id as string;
}
async function approve(formulaId: string): Promise<void> {
  const sub = await post('pdm', `/master/formulas/${formulaId}/submit`);
  expectOk(sub);
  expectOk(await post('qam', `/core/approvals/${sub.body.approvalId}/approve`, { signature: sign('APPROVED', 'Formula checked') }));
}

/** A released batch with its issue verified (IN_PROCESS), ready for its stages to be signed. */
async function batch(): Promise<string> {
  const o = await post('planner', '/prod/orders', { productId: ids.product, plannedDate: TODAY, batchSize: '1000' });
  expectOk(o, 201);
  expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
  const iss = await post('store', `/prod/orders/${o.body.id}/issues`, { barcode: ids.lot, qty: '10', signature: sign('PERFORMED', 'Weighed') });
  expectOk(iss, 201);
  expectOk(await post('op2', `/prod/orders/${o.body.id}/issues/${iss.body.id}/verify`, { signature: sign('REVIEWED', 'Weight checked') }));
  return o.body.id as string;
}
const stagesOf = async (order: string) => (await get('op', `/prod/orders/${order}/stages`)).body.stages as Stage[];
const signStage = (order: string, stage: string, over: Body = {}) =>
  post('op', `/prod/orders/${order}/stages/${stage}/sign`, { productionLineId: ids.line, machineHours: '1', labourHours: '2', signature: sign('PERFORMED'), ...over });
const results = (checks: Check[], lod: string, hardness: string) => [
  { checkId: checks.find((c) => c.name === 'LOD')!.id, value: lod },
  { checkId: checks.find((c) => c.name === 'Hardness')!.id, value: hardness },
];
const deviation = async (order: string) => {
  const d = await post('pdm', '/qa/deviations', { orderId: order, category: 'PROCESS', description: 'IPC result outside its limits' });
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
    ['pdm', ['PRODUCTION_MANAGER']],
    ['qam', ['QA_MANAGER']],
    ['ipqa', ['QA_OFFICER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `ipc_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `ipc_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.cat = await one(mappedCategorySql('GEN', 'General'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'RM1', 'RM bay') RETURNING id`, [wh]);
  });
  const line = await post('pdm', '/master/production-lines', { code: 'GRAN-1', name: 'Granulation 1' });
  expectOk(line, 201);
  ids.line = line.body.id;
  ids.exc = await item('EXC-IPC', 'EXCIPIENT', ids.kg!);
  ids.product = await product(await item('FG-IPC', 'FG', ids.tab!, 24));
  ids.lot = await receive(ids.exc!, '500');
}, 120_000);

async function product(fgItemId: string): Promise<string> {
  return inTx('1', () => one(`INSERT INTO master.products (item_id) VALUES ($1) RETURNING id`, [fgItemId]));
}

afterAll(async () => {
  await client.end();
});

describe('IPC checks on the formula stage (0092)', () => {
  it('are set with the routing while DRAFT, refused without a limit, with lower above upper or listed twice, frozen once approved and copied to a new version', async () => {
    const f = await draftFormula(ids.product!);
    const put = (stages: Body[]) => call('put', 'pdm', `/master/formulas/${f}/stages`, { stages });
    const gran = (ipcChecks: Body[]) => [{ name: 'Granulation', lineClearanceRequired: false, ipcRequired: false, ipcChecks }];
    expectError(await put(gran([{ name: 'LOD', unit: '%' }])), 400, 'VALIDATION_FAILED');
    expectError(await put(gran([{ name: 'Hardness', lowerLimit: '8', upperLimit: '4' }])), 400, 'VALIDATION_FAILED');
    expectError(await put(gran([{ name: 'Hardness', lowerLimit: 'abc' }])), 400, 'VALIDATION_FAILED');
    expectError(await put(gran([{ name: 'LOD', upperLimit: '2' }, { name: 'lod', upperLimit: '3' }])), 400, 'VALIDATION_FAILED');
    // Exact comparison: 10 is above 9.9999 though it sorts below it as text.
    expectError(await put(gran([{ name: 'Weight', lowerLimit: '10', upperLimit: '9.9999' }])), 400, 'VALIDATION_FAILED');

    const set = await put(ROUTING);
    expectOk(set);
    const stages = set.body.stages as { name: string; ipcChecks: Body[] }[];
    expect(stages[0]!.ipcChecks).toEqual([
      { id: expect.any(String), seq: 1, name: 'LOD', unit: '%', lowerLimit: null, upperLimit: '2.0000' },
      { id: expect.any(String), seq: 2, name: 'Hardness', unit: 'kp', lowerLimit: '4.0000', upperLimit: '8.0000' },
    ]);
    expect(stages[1]!.ipcChecks).toEqual([]);
    // Setting the routing again replaces the checks.
    expectOk(await put(ROUTING));
    expect((await client.query(`SELECT count(*)::int AS n FROM master.formula_stage_ipc_checks WHERE formula_id = $1`, [f])).rows[0].n).toBe(2);

    await approve(f);
    ids.formula = f;
    expectError(await put(ROUTING), 409, 'RECORD_LOCKED');
    const check = (await client.query<{ id: string }>(`SELECT id FROM master.formula_stage_ipc_checks WHERE formula_id = $1 ORDER BY id LIMIT 1`, [f])).rows[0]!.id;
    expect(await dbError('1', () => client.query(`UPDATE master.formula_stage_ipc_checks SET upper_limit = 9 WHERE id = $1`, [check]))).toMatch(/^RECORD_LOCKED/);
    expect(await dbError('1', () => client.query(`DELETE FROM master.formula_stage_ipc_checks WHERE id = $1`, [check]))).toMatch(/^RECORD_LOCKED/);

    const v2 = await post('pdm', '/master/formulas', { productId: ids.product, batchSize: '1000', batchUomId: ids.tab, yieldMinPct: '90', yieldMaxPct: '101' });
    expectOk(v2, 201);
    const copied = (await get('pdm', `/master/formulas/${v2.body.id}`)).body.stages as { name: string; ipcChecks: Body[] }[];
    expect(copied[0]!.ipcChecks.map((c) => [c.name, c.lowerLimit, c.upperLimit])).toEqual([
      ['LOD', null, '2.0000'],
      ['Hardness', '4.0000', '8.0000'],
    ]);
    // A check of the new version belongs to a stage of that version (DB).
    const oldStage = (await client.query<{ id: string }>(`SELECT id FROM master.master_formula_stages WHERE formula_id = $1 ORDER BY stage_no LIMIT 1`, [f])).rows[0]!.id;
    expect(
      await dbError('1', () =>
        client.query(`INSERT INTO master.formula_stage_ipc_checks (formula_id, formula_stage_id, seq, name, upper_limit) VALUES ($1, $2, 9, 'Friability', 1)`, [v2.body.id, oldStage]),
      ),
    ).toMatch(/^VALIDATION_FAILED/);
    // The DB refuses a check without limits or with lower above upper.
    const newStage = (await client.query<{ id: string }>(`SELECT id FROM master.master_formula_stages WHERE formula_id = $1 ORDER BY stage_no LIMIT 1`, [v2.body.id])).rows[0]!.id;
    expect(await dbError('1', () => client.query(`INSERT INTO master.formula_stage_ipc_checks (formula_id, formula_stage_id, seq, name) VALUES ($1, $2, 9, 'Friability')`, [v2.body.id, newStage]))).toMatch(/check constraint/);
    expect(
      await dbError('1', () =>
        client.query(`INSERT INTO master.formula_stage_ipc_checks (formula_id, formula_stage_id, seq, name, lower_limit, upper_limit) VALUES ($1, $2, 9, 'Friability', 2, 1)`, [v2.body.id, newStage]),
      ),
    ).toMatch(/check constraint/);
  });
});

describe('IPC results at stage sign-off (0092)', () => {
  it('limits are inclusive and either may be open', () => {
    expect(withinLimits('2.0000', null, '2.0000')).toBe(true);
    expect(withinLimits('2.0001', null, '2.0000')).toBe(false);
    expect(withinLimits('4', '4', '8')).toBe(true);
    expect(withinLimits('3.9999', '4', '8')).toBe(false);
    expect(withinLimits('-1', null, '0')).toBe(true);
    expect(withinLimits('100', '1', null)).toBe(true);
  });

  it('the signature covers the results and the deviation', () => {
    expect(stageSubject('5', '7', '1', '2')).toBe('BATCH_STAGE:5:7:1.0000:2.0000');
    expect(stageSubject('5', '7', '1', '2', [{ checkId: '12', value: '1.5' }, { checkId: '3', value: '6' }], '9')).toBe(
      'BATCH_STAGE:5:7:1.0000:2.0000:IPC:3=6.0000,12=1.5000:DEV:9',
    );
  });

  it('within limits: every check answered, results stored and flagged; refused when a result is missing, unknown or given twice', async () => {
    const order = await batch();
    const [gran, pack] = await stagesOf(order);
    expect(gran!.ipcChecks.map((c) => c.name)).toEqual(['LOD', 'Hardness']);
    expect(pack!.ipcChecks).toEqual([]);
    const checks = gran!.ipcChecks;
    expectError(await signStage(order, gran!.id), 422, 'IPC_RESULTS_INCOMPLETE');
    expectError(await signStage(order, gran!.id, { ipcResults: results(checks, '1.2', '6').slice(0, 1) }), 422, 'IPC_RESULTS_INCOMPLETE');
    expectError(await signStage(order, gran!.id, { ipcResults: [...results(checks, '1.2', '6'), { checkId: '999999', value: '1' }] }), 400, 'VALIDATION_FAILED');
    expectError(await signStage(order, gran!.id, { ipcResults: [...results(checks, '1.2', '6'), { checkId: checks[0]!.id, value: '1' }] }), 400, 'VALIDATION_FAILED');
    expectError(await signStage(order, gran!.id, { ipcResults: results(checks, '1.2', 'six') }), 400, 'VALIDATION_FAILED');
    // A deviation is named only for a result outside its limits.
    const dev = await deviation(order);
    expectError(await signStage(order, gran!.id, { ipcResults: results(checks, '1.2', '6'), deviationId: dev.id }), 400, 'VALIDATION_FAILED');

    expectOk(await signStage(order, gran!.id, { ipcResults: results(checks, '2', '4') }));
    const [signed] = await stagesOf(order);
    expect(signed!.status).toBe('SIGNED');
    expect(signed!.ipcResults.map((r) => [r.value, r.withinLimits])).toEqual([
      ['2.0000', true],
      ['4.0000', true],
    ]);
    expect(signed!.ipcDeviationId).toBeNull();
    // A stage without checks signs as before.
    expectOk(await signStage(order, pack!.id));
  });

  it('out of limits: refused without a deviation, with a deviation of another batch or one no longer OPEN; signed with an OPEN deviation of the batch', async () => {
    const order = await batch();
    const other = await batch();
    const [gran] = await stagesOf(order);
    const outOfLimits = results(gran!.ipcChecks, '2.5', '6');
    expectError(await signStage(order, gran!.id, { ipcResults: outOfLimits }), 422, 'DEVIATION_REQUIRED');
    const otherDev = await deviation(other);
    expectError(await signStage(order, gran!.id, { ipcResults: outOfLimits, deviationId: otherDev.id }), 422, 'DEVIATION_NOT_OPEN');
    const reviewed = await deviation(order);
    expectOk(await post('ipqa', `/qa/deviations/${reviewed.id}/review`, { impactAssessment: 'Reviewed the granulation record', capa: 'Check the dryer' }));
    expectError(await signStage(order, gran!.id, { ipcResults: outOfLimits, deviationId: reviewed.id }), 422, 'DEVIATION_NOT_OPEN');

    const dev = await deviation(order);
    expectOk(await signStage(order, gran!.id, { ipcResults: outOfLimits, deviationId: dev.id }));
    const [signed] = await stagesOf(order);
    expect(signed!.ipcResults.map((r) => [r.value, r.withinLimits])).toEqual([
      ['2.5000', false],
      ['6.0000', true],
    ]);
    expect({ id: signed!.ipcDeviationId, docNo: signed!.ipcDeviationDocNo }).toEqual({ id: dev.id, docNo: dev.docNo });
  });

  it('DB: results are append-only and only for a PENDING stage with the check’s limits; signing needs every result and, out of limits, an OPEN deviation of the batch', async () => {
    const order = await batch();
    const [gran] = await stagesOf(order);
    const [lod, hardness] = gran!.ipcChecks;
    const esign = (await client.query<{ id: string }>(`SELECT id FROM core.e_signatures ORDER BY id DESC LIMIT 1`)).rows[0]!.id;
    const insertResult = (checkId: string, value: string, within: boolean, upper: string | null = null) =>
      client.query(
        `INSERT INTO prod.ipc_results (order_id, batch_stage_id, ipc_check_id, name, unit, lower_limit, upper_limit, result_value, within_limits)
         SELECT $1, $2, c.id, c.name, c.unit, c.lower_limit, coalesce($5::numeric, c.upper_limit), $3, $4 FROM master.formula_stage_ipc_checks c WHERE c.id = $6`,
        [order, gran!.id, value, within, upper, checkId],
      );
    const signSql = (deviationId: string | null = null) => async () => {
      await history('prod.batch_stages', gran!.id, 'PENDING', 'SIGNED', userIds.op);
      await client.query(
        `UPDATE prod.batch_stages SET status = 'SIGNED', production_line_id = $2, machine_hours = 1, labour_hours = 1, signed_by = $3, signed_at = now(), sign_esign_id = $4, ipc_deviation_id = $5 WHERE id = $1`,
        [gran!.id, ids.line, userIds.op, esign, deviationId],
      );
    };
    expect(await dbError(userIds.op!, signSql())).toMatch(/^IPC_RESULTS_INCOMPLETE/);
    expect(await dbError(userIds.op!, () => insertResult(lod!.id, '2.5', true))).toMatch(/check constraint/);
    expect(await dbError(userIds.op!, () => insertResult(lod!.id, '2.5', true, '3'))).toMatch(/^VALIDATION_FAILED/);
    const outside = async () => {
      await insertResult(lod!.id, '2.5', false);
      await insertResult(hardness!.id, '6', true);
    };
    expect(await dbError(userIds.op!, async () => (await outside(), await signSql()()))).toMatch(/^DEVIATION_REQUIRED/);
    const otherDev = await deviation(await batch());
    expect(await dbError(userIds.op!, async () => (await outside(), await signSql(otherDev.id)()))).toMatch(/^DEVIATION_NOT_OPEN/);
    // The deviation is named only when the stage is signed.
    const dev = await deviation(order);
    expect(await dbError(userIds.op!, () => client.query(`UPDATE prod.batch_stages SET ipc_deviation_id = $2 WHERE id = $1`, [gran!.id, dev.id]))).toMatch(/RECORD_LOCKED|check constraint/);

    await inTx(userIds.op!, async () => {
      await outside();
      await signSql(dev.id)();
    });
    expect(await dbError(userIds.op!, () => insertResult(lod!.id, '1', true))).toMatch(/^RECORD_LOCKED/);
    expect(await dbError('1', () => client.query(`UPDATE prod.ipc_results SET result_value = 1 WHERE batch_stage_id = $1`, [gran!.id]))).not.toBe('no error');
    expect(await dbError('1', () => client.query(`DELETE FROM prod.ipc_results WHERE batch_stage_id = $1`, [gran!.id]))).not.toBe('no error');
    expect(await dbError('1', () => client.query(`UPDATE prod.batch_stages SET ipc_deviation_id = NULL WHERE id = $1`, [gran!.id]))).toMatch(/^RECORD_LOCKED/);
  });
});
