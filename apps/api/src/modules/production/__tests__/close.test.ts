// Cost rates per line and batch close (M6 task 6; 0059): HTTP happy paths and every refusal; DB backstops with raw SQL.
// Architecture §4 IN_PROCESS → AWAITING_QA (Supervisor submits, Production Manager approves with e-signature), §6
// conversion absorbed + FG cost adjustment (owner Q8, Q13), LOT_EMPTY → production variance (owner Q11), toll batch:
// ALBERT material + conversion → cost of toll manufacturing, the toll FG lot stays at zero (owner 2026-12-01).
// After every close the batch's WIP is zero and the inventory GL equals the stock ledger.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Decimal } from 'decimal.js';
import type { BatchStagesDto } from '@albert/shared';
import pdfmake from 'pdfmake';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl, env } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { runSeed } from '../../../db/seed/run';
import { addDays, companyToday } from '../../../core/dates';
import { type Actor } from '../../../core/transition/transition';
import { createLot, createReturnLot, postMovement, reserveDeliveryPick } from '../../../engines/inventory';
import { requestSample } from '../../qc/sample-requests.service';
import { postStockJournal } from '../../../engines/posting';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { moveLotForTest } from '../../../test/lot-fixtures';
import { stageCost } from '../closes.service';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const userIds: Record<string, string> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;
let sampleSequence = 0;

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

async function actorOf(user: string): Promise<Actor> {
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, userIds[user]!));
  return { userId: userIds[user]!, companyId: '1', permissions: new Set(keys) };
}

async function item(code: string, type: string, baseUom: string, shelfLifeMonths: number | null = null, qcRequired = false): Promise<string> {
  const id = await inTx(userIds.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required, shelf_life_months) VALUES ($1, $1, $2, $3, $4, 'DRAFT', $6, $5) RETURNING id`,
      [code, type, ids.cat, baseUom, shelfLifeMonths, qcRequired],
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

async function receive(itemId: string, qty: string, ownerCustomerId?: string, api?: { assayPct: string; waterPct: string }): Promise<string> {
  const lotNo = `CLS-${++seq}`;
  const store = await actorOf('store');
  await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, store, { source: 'GRN', itemId, lotNo, unitCost: ownerCustomerId ? '0' : '12.5', expiryDate: addDays(TODAY, 700), ownerCustomerId, ...api });
    const m = await postMovement(tx, store, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty, date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
    // Its GRN journal too, so the inventory GL equals the ledger from the start (customer stock posts nothing).
    await postStockJournal(tx, store, { movements: [m], narration: 'Test receipt' });
  });
  return lotNo;
}

const ROUTING: Body[] = [
  { name: 'Compression', lineClearanceRequired: false, ipcRequired: false },
  { name: 'Packing', lineClearanceRequired: false, ipcRequired: false },
];

async function approvedFormula(productId: string, lines: Body[], routing = ROUTING): Promise<string> {
  const f = await post('pdm', '/master/formulas', { productId, batchSize: '1000', batchUomId: ids.tab, yieldMinPct: '98', yieldMaxPct: '101' });
  expectOk(f, 201);
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/lines`, { lines }));
  expectOk(await call('put', 'pdm', `/master/formulas/${f.body.id}/stages`, { stages: routing }));
  const sub = await post('pdm', `/master/formulas/${f.body.id}/submit`);
  expectOk(sub);
  expectOk(await post('qam', `/core/approvals/${sub.body.approvalId}/approve`, { signature: sign('APPROVED', 'Formula checked') }));
  return f.body.id as string;
}

async function product(fgItemId: string, customerId: string | null = null): Promise<string> {
  return inTx('1', () => one(`INSERT INTO master.products (item_id, customer_id) VALUES ($1, $2) RETURNING id`, [fgItemId, customerId]));
}

/** Plans and releases a batch of 1000 tablets; issues and verifies each [lotNo, qty]; signs both stages. */
async function runBatch(productId: string, issues: [string, string][], line = ids.line!): Promise<{ order: string; batchNo: string }> {
  const o = await post('planner', '/prod/orders', { productId, plannedDate: TODAY, batchSize: '1000' });
  expectOk(o, 201);
  expectOk(await post('planner', `/prod/orders/${o.body.id}/release`));
  await workBatch(o.body.id as string, issues, line);
  return { order: o.body.id, batchNo: o.body.batchNo };
}
/** On a RELEASED order: issues and verifies each [lotNo, qty]; clears the line where needed and signs every stage. */
async function workBatch(order: string, issues: [string, string][], line: string): Promise<void> {
  for (const [lotNo, qty] of issues) {
    const iss = await post('store', `/prod/orders/${order}/issues`, { barcode: lotNo, qty, signature: sign('PERFORMED', 'Weighed') });
    expectOk(iss, 201);
    expectOk(await post('op2', `/prod/orders/${order}/issues/${iss.body.id}/verify`, { signature: sign('REVIEWED', 'Weight checked') }));
  }
  const stages = ((await get('op', `/prod/orders/${order}/stages`)).body as BatchStagesDto).stages;
  for (const s of stages) {
    if (s.lineClearanceRequired) {
      const clearance = await post('op', `/prod/orders/${order}/stages/${s.id}/clearances`, {
        productionLineId: line, notes: 'Line cleared before compression', signature: sign('PERFORMED'),
      });
      expectOk(clearance, 201);
      const clearanceId = (clearance.body as BatchStagesDto).stages.find((stage) => stage.id === s.id)!.clearances[0]!.id;
      expectOk(await post('ipqa', `/prod/orders/${order}/clearances/${clearanceId}/verify`, { signature: sign('REVIEWED') }));
    }
    expectOk(await post('op', `/prod/orders/${order}/stages/${s.id}/sign`, {
      productionLineId: line, machineHours: '1', labourHours: '2', ipcNotes: s.ipcRequired ? 'IPC mass confirmed' : undefined, signature: sign('PERFORMED'),
    }));
  }
}
/** Records (op) and verifies (sup2) the output. */
async function output(order: string, qty: string, doer = 'op', checker = 'sup2'): Promise<void> {
  const rec = await post(doer, `/prod/orders/${order}/outputs`, { qty, locationId: ids.fgLoc, signature: sign('PERFORMED', 'Counted at packing') });
  expectOk(rec, 201);
  expectOk(await post(checker, `/prod/orders/${order}/outputs/${rec.body.outputs[0].id}/verify`, { signature: sign('REVIEWED', 'Count checked') }));
}
const submit = (who: string, order: string) => post(who, `/prod/orders/${order}/close`, {});
const decide = (who: string, approvalId: string, action: 'approve' | 'reject', reason = 'Batch record checked') =>
  post(who, `/core/approvals/${approvalId}/${action}`, { signature: sign(action === 'approve' ? 'APPROVED' : 'REJECTED', reason) });

async function approveFgSpec(itemId: string): Promise<void> {
  const spec = await post('qc', '/qc/specs', { itemId });
  expectOk(spec, 201);
  expectOk(await call('put', 'qc', `/qc/specs/${spec.body.id}/tests`, {
    tests: [{ name: 'FG identification', resultType: 'TEXT', textLimit: 'Matches reference' }],
  }));
  expectOk(await post('qc', `/qc/specs/${spec.body.id}/submit`));
  expectOk(await post('qcm', `/qc/specs/${spec.body.id}/approve`, { signature: sign('APPROVED') }));
}

async function sampleOutput(lotId: string): Promise<{ requestId: string; specTestId: string }> {
  const requestId = await one('SELECT id FROM qc.sample_requests WHERE lot_id = $1', [lotId]);
  const taken = await request(app).post(`/api/v1/qc/samples/${requestId}/take`)
    .set('Authorization', `Bearer ${tokens.qc}`).set('Idempotency-Key', `m7-sample-${++sampleSequence}`)
    .send({ locationId: ids.fgLoc, testQty: '1' });
  expectOk(taken);
  return { requestId, specTestId: taken.body.tests[0].id as string };
}

const enterFgResult = (sample: Awaited<ReturnType<typeof sampleOutput>>, complies = true, analyst = 'qc') => post(analyst, `/qc/samples/${sample.requestId}/results`, {
  results: [{ specTestId: sample.specTestId, textValue: complies ? 'Matches reference' : 'Unexpected result', complies }],
});
const reviewFgResult = (requestId: string, who = 'qcm') =>
  post(who, `/qc/samples/${requestId}/review`, { signature: sign('REVIEWED') });
const qaRelease = (order: string, who = 'qam') =>
  post(who, `/qa/batches/${order}/release`, { signature: sign('RELEASED', 'QA reviewed the complete record') });
const qaReject = (order: string, who = 'qam') =>
  post(who, `/qa/batches/${order}/reject`, { signature: sign('REJECTED', 'QA rejects the finished goods') });

/** The batch's journal lines of an event: [account code, debit, credit]. */
const journal = async (order: string, event: string) =>
  (
    await client.query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, l.debit::text, l.credit::text FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id JOIN fin.accounts a ON a.id = l.account_id
        WHERE e.event = $2 AND e.source_type = 'PROD_ORDER' AND e.source_id = $1 AND e.status = 'POSTED' ORDER BY l.id`,
      [order, event],
    )
  ).rows.map((r) => [r.code, r.debit, r.credit]);
const wipOf = async (order: string) =>
  new Decimal((await client.query<{ v: string }>(`SELECT prod.batch_wip_balance($1)::text AS v`, [order])).rows[0]!.v).toFixed(2);
const lotOf = async (batchNo: string) =>
  (
    await client.query<{ id: string; unit_cost: string; closed: boolean; owner_type: string }>(
      `SELECT id, unit_cost::text, batch_closed_at IS NOT NULL AS closed, owner_type FROM inv.lots WHERE lot_no = $1`,
      [batchNo],
    )
  ).rows[0]!;
const lotValue = async (lotId: string) =>
  new Decimal((await client.query<{ v: string }>(`SELECT COALESCE(sum(value), 0)::text AS v FROM inv.stock_movements WHERE lot_id = $1`, [lotId])).rows[0]!.v).toFixed(2);
const statusOf = async (order: string) => (await client.query<{ status: string }>(`SELECT status FROM prod.production_orders WHERE id = $1`, [order])).rows[0]!.status;

/** Owner 2026-11-18: the inventory GL balance equals the sum of the own-stock ledger values. */
async function glEqualsLedger(): Promise<void> {
  const { rows: gl } = await client.query<{ v: string }>(
    `SELECT COALESCE(sum(l.debit - l.credit), 0)::text AS v FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE e.status IN ('POSTED', 'REVERSED') AND fin.is_inventory_account(e.company_id, l.account_id)`,
  );
  const { rows: led } = await client.query<{ v: string }>(
    `SELECT COALESCE(sum(m.value), 0)::text AS v FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id WHERE l.owner_type = 'OWN'`,
  );
  expect(new Decimal(gl[0]!.v).toFixed(2)).toBe(new Decimal(led[0]!.v).toFixed(2));
}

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
    ['ipqa', ['QA_OFFICER']],
    ['admin', ['SYSTEM_ADMIN']],
    ['qc', ['QC_ANALYST']],
    ['qcm', ['QC_MANAGER']],
    ['qaReviewer', ['QA_MANAGER', 'QC_MANAGER']],
    ['qaOutputDoer', ['QA_MANAGER', 'PRODUCTION_OPERATOR']],
    ['qaOutputChecker', ['QA_MANAGER', 'PRODUCTION_SUPERVISOR']],
    ['qaCloser', ['QA_MANAGER', 'PRODUCTION_MANAGER']],
    ['qaAnalyst', ['QA_MANAGER', 'QC_ANALYST']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['fm', ['FINANCE_MANAGER']],
  ];
  for (const [name, roles] of people) {
    userIds[name] = await createTestUser({ username: `cls_${name}`, roleCodes: roles });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `cls_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken;
  }
  await inTx('1', async () => {
    ids.tab = await one(`INSERT INTO master.uoms (code, name) VALUES ('TAB', 'Tablet') RETURNING id`);
    ids.kg = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.cat = await one(mappedCategorySql('GEN', 'General'));
    ids.toll = await one(`INSERT INTO master.customers (code, name, ntn, is_toll_customer, status) VALUES ('TOLLCLS', 'Toll', '1234567', true, 'ACTIVE') RETURNING id`);
    await history('master.customers', ids.toll, null, 'ACTIVE');
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'RM1', 'RM bay') RETURNING id`, [wh]);
    ids.fgLoc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'FGQ', 'FG quarantine') RETURNING id`, [wh]);
  });
  for (const [key, code] of [['line', 'COMP-1'], ['line2', 'PACK-1']] as const) {
    const line = await post('pdm', '/master/production-lines', { code, name: code });
    expectOk(line, 201);
    ids[key] = line.body.id;
  }
  ids.exc = await item('EXC-CLS', 'EXCIPIENT', ids.kg!);
  ids.exc2 = await item('EXC-CLS-2', 'EXCIPIENT', ids.kg!);
  ids.product = await product(await item('FG-CLS', 'FG', ids.tab!, 24));
  ids.productToll = await product(await item('FG-CLS-TOLL', 'FG', ids.tab!, 24), ids.toll);
  await approvedFormula(ids.product!, [{ itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg }]);
  await approvedFormula(ids.productToll!, [
    { itemId: ids.exc, qtyPerBatch: '10', uomId: ids.kg, suppliedBy: 'CUSTOMER' },
    { itemId: ids.exc2, qtyPerBatch: '4', uomId: ids.kg, suppliedBy: 'ALBERT' },
  ]);
  ids.lot = await receive(ids.exc!, '500');
  ids.lot2 = await receive(ids.exc2!, '100');
  ids.tollLot = await receive(ids.exc!, '50', ids.toll);
}, 120_000);

afterAll(async () => {
  await client.end();
});

describe('batch manufacturing record', () => {
  const bmr = (order: string) => `/prod/orders/${order}/bmr`;
  const batch = () => runBatch(ids.bmrProduct!, [[ids.bmrApiLot!, '10.1833'], [ids.bmrFillerLot!, '49.8167']], ids.bmrLine);
  const rowFile = async (id: string) => {
    const { rows } = await client.query<{ storage_key: string }>(
      `SELECT storage_key FROM core.attachments WHERE record_table = 'prod.batch_records' AND record_id = $1`, [id],
    );
    return path.resolve(env.STORAGE_DIR, rows[0]!.storage_key);
  };
  const pdf = (who: string, order: string, id: string) => get(who, `${bmr(order)}/${id}/pdf`).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  const create = (order: string, reason?: string) => post('sup', bmr(order), { reason });

  beforeAll(async () => {
    const api = await item('API-BMR', 'API', ids.kg!);
    const filler = await item('FILLER-BMR', 'EXCIPIENT', ids.kg!);
    const fgItem = await item('FG-BMR', 'FG', ids.tab!, 24);
    ids.bmrProduct = await product(fgItem);
    await approveFgSpec(fgItem);
    await approvedFormula(ids.bmrProduct, [
      { itemId: api, qtyPerBatch: '10', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: filler, qtyPerBatch: '50', uomId: ids.kg, isFiller: true },
    ], [{ name: 'BMR Compression', lineClearanceRequired: true, ipcRequired: true }]);
    ids.bmrApiLot = await receive(api, '500', undefined, { assayPct: '98.2', waterPct: '1.2' });
    ids.bmrFillerLot = await receive(filler, '1000');
    const line = await post('pdm', '/master/production-lines', { code: 'BMR-LINE', name: 'BMR line' });
    expectOk(line, 201);
    ids.bmrLine = line.body.id;
    expectOk(await post('fm', '/fin/cost-rates', { productionLineId: ids.bmrLine, effectiveFrom: TODAY, machineRate: '500', labourRate: '200', overheadPct: '10' }), 201);
    for (const [key, value] of [['name', 'BMR Test Pharmaceuticals'], ['address', 'BMR Test plant address'], ['drap_licence_no', 'BMR-LICENCE-1']]) {
      expectOk(await call('put', 'admin', `/core/settings/company.${key}`, {
        value, reason: 'BMR test header',
        countersign: { username: 'cls_qam', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Verified header' },
      }));
    }
  });

  it('renders the recorded batch, potency, dispensing, clearance, stages, yield and close in a checksum-verified PDF', async () => {
    const { order, batchNo } = await batch();
    await expect(inTx(userIds.planner!, () => client.query(
      `UPDATE prod.production_order_lots SET planned_assay_pct = 100 WHERE order_id = $1 AND potency_pct IS NOT NULL`, [order],
    ))).rejects.toThrow(/planned assay and water are fixed/);
    expectOk(await post('store', `/prod/orders/${order}/returns`, {
      barcode: ids.bmrFillerLot, qty: '1', locationId: ids.loc, reason: 'Unused filler returned',
    }), 201);
    await output(order, '990');
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    const spy = vi.spyOn(pdfmake, 'createPdf');
    try {
      const generated = await create(order);
      expectOk(generated, 201);
      expect(generated.body).toMatchObject({ version: 1, status: 'CURRENT', createdBy: userIds.sup, reason: null, fileName: `BMR-${batchNo}-v1.pdf` });
      expect(spy).toHaveBeenCalledTimes(1);
      const body = JSON.stringify(spy.mock.calls[0]![0].content);
      for (const fragment of [
        'BATCH MANUFACTURING RECORD', 'BMR Test Pharmaceuticals', 'BMR Test plant address', 'BMR-LICENCE-1',
        batchNo, 'FG-BMR', 'Formula version  1', 'Batch size  1000.0000 TAB',
        'API-BMR', ids.bmrApiLot!, '10.0000', '98.2000%', '1.2000%', '10.1833',
        'Filler compensation', '49.8167', 'reduction 0.1833 KG', 'RETURN', '1.0000 KG', 'Unused filler returned',
        'Test cls_store', 'Test cls_op2', 'No checker recorded',
        'Line cleared before compression', 'Test cls_ipqa', 'Test cls_op', 'BMR-LINE', 'PKT',
        'Machine hours  1.0000', 'Labour hours  2.0000', 'IPC mass confirmed',
        'Output  990.0000 TAB', 'Yield  99.0000%', '98.0000% to 101.0000%', 'Within range', 'Test cls_sup2',
        'Conversion cost  PKR 990.00', 'Final batch cost  PKR 1727.50', 'Test cls_pdm', 'Deviations', 'None recorded',
        'Extra issuances (beyond the lot plan)', 'No extra issuances',
      ]) expect(body, fragment).toContain(fragment);
      const response = await pdf('op', order, generated.body.id);
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('application/pdf');
      expect(response.body.subarray(0, 5).toString()).toBe('%PDF-');
      expect(createHash('sha256').update(response.body).digest('hex')).toBe(generated.body.sha256);
    } finally {
      spy.mockRestore();
    }
  });

  it('requires a reason to supersede, keeps the old PDF and records the close in the new version', async () => {
    const { order } = await batch();
    // An extra issue (0075) has its own BMR section with the reason and the Production Manager's authorisation.
    const filler = (await get('op', `/prod/orders/${order}`)).body.materials.find((m: { isFiller: boolean }) => m.isFiller);
    const extra = await post('store', `/prod/orders/${order}/extra-issues`, {
      materialId: filler.id, barcode: ids.bmrFillerLot, qty: '0.5', reason: 'Spillage at compression', signature: sign('PERFORMED', 'Weighed'),
      authorization: { username: 'cls_pdm', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Top-up authorised' },
    });
    expectOk(extra, 201);
    expectOk(await post('op2', `/prod/orders/${order}/issues/${extra.body.id}/verify`, { signature: sign('REVIEWED', 'Weight checked') }));
    await output(order, '1000');
    expectError(await create(order, 'First generation'), 400, 'VALIDATION_FAILED');
    const spy = vi.spyOn(pdfmake, 'createPdf');
    let first: Awaited<ReturnType<typeof create>>;
    try {
      first = await create(order);
      const body = JSON.stringify(spy.mock.calls[0]![0].content);
      for (const fragment of ['Extra issuances (beyond the lot plan)', 'Spillage at compression', 'Test cls_pdm', '0.5000 KG']) expect(body, fragment).toContain(fragment);
    } finally {
      spy.mockRestore();
    }
    expectOk(first, 201);
    const firstPdf = await pdf('op', order, first.body.id);
    expect(firstPdf.status).toBe(200);
    expectError(await create(order), 400, 'VALIDATION_FAILED');
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    const regenerated = await create(order, 'Batch close approved');
    expectOk(regenerated, 201);
    expect(regenerated.body).toMatchObject({ version: 2, status: 'CURRENT', reason: 'Batch close approved' });
    expect(regenerated.body.sha256).not.toBe(first.body.sha256);
    const list = await get('op', bmr(order));
    expectOk(list);
    expect(list.body).toMatchObject({
      outputVerified: true, qaDecided: false,
      items: [{ id: regenerated.body.id, version: 2, status: 'CURRENT' }, { id: first.body.id, version: 1, status: 'SUPERSEDED' }],
    });
    const old = await pdf('op', order, first.body.id);
    expect(old.status).toBe(200);
    expect(old.body).toEqual(firstPdf.body);
    const { rows } = await client.query(
      `SELECT actor_id, reason FROM core.status_history WHERE entity_table = 'prod.batch_records' AND entity_id = $1 AND to_status = 'SUPERSEDED'`,
      [first.body.id],
    );
    expect(rows).toEqual([{ actor_id: userIds.sup, reason: 'Batch close approved' }]);
  });

  it('never serves a PDF whose stored bytes no longer match the hash', async () => {
    const { order } = await batch();
    await output(order, '1000');
    const generated = await create(order);
    expectOk(generated, 201);
    const file = await rowFile(generated.body.id);
    const original = await readFile(file);
    try {
      await writeFile(file, '%PDF-1.4 altered');
      const response = await get('op', `${bmr(order)}/${generated.body.id}/pdf`);
      expectError(response, 500, 'FILE_INTEGRITY_FAILED');
      expect(response.headers['content-type']).toContain('application/json');
    } finally {
      await writeFile(file, original);
    }
  });

  it('refuses generation until the output is verified and refuses manually supplied batch data', async () => {
    const { order } = await batch();
    const signed = await post('op', `/prod/orders/${order}/outputs`, { qty: '990', locationId: ids.fgLoc, signature: sign('PERFORMED') });
    expectOk(signed, 201);
    expectError(await create(order), 422, 'OUTPUT_NOT_VERIFIED');
    expectError(await post('sup', bmr(order), { batchSize: '5' }), 400, 'VALIDATION_FAILED');
    expect((await get('op', bmr(order))).body).toEqual({ outputVerified: false, qaDecided: false, items: [] });
  });

  it('freezes versions after QA release and leaves the issued PDF readable', async () => {
    const { order, batchNo } = await batch();
    await output(order, '990');
    const sample = await sampleOutput((await lotOf(batchNo)).id);
    expectOk(await enterFgResult(sample));
    expectOk(await reviewFgResult(sample.requestId));
    const generated = await create(order);
    expectOk(generated, 201);
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    expectOk(await qaRelease(order));
    expectError(await create(order, 'QA released the batch'), 409, 'INVALID_TRANSITION');
    await expect(inTx(userIds.sup!, () => client.query(
      `UPDATE prod.batch_records SET status = 'SUPERSEDED' WHERE id = $1`, [generated.body.id],
    ))).rejects.toThrow(/BMR is locked after the QA decision/);
    expect((await get('op', bmr(order))).body).toMatchObject({ qaDecided: true, items: [{ id: generated.body.id, status: 'CURRENT' }] });
    expect((await pdf('op', order, generated.body.id)).status).toBe(200);
  });

  it('separates generate and view permissions and scopes downloads to their batch', async () => {
    const { order } = await batch();
    await output(order, '990');
    expectError(await post('op', bmr(order)), 403, 'FORBIDDEN');
    expectError(await post('pdm', bmr(order)), 403, 'FORBIDDEN');
    const generated = await create(order);
    expectOk(generated, 201);
    expectOk(await get('qam', bmr(order)));
    expectError(await get('qc', bmr(order)), 403, 'FORBIDDEN');
    expectError(await get('qc', `${bmr(order)}/${generated.body.id}/pdf`), 403, 'FORBIDDEN');
    const other = await batch();
    expectError(await get('op', `${bmr(other.order)}/${generated.body.id}/pdf`), 404, 'NOT_FOUND');
  });

  it('flags verified output outside its range and refuses DB edits, deletes and superseding without a successor', async () => {
    const { order } = await batch();
    await output(order, '950');
    const spy = vi.spyOn(pdfmake, 'createPdf');
    let recordId: string;
    try {
      const generated = await create(order);
      expectOk(generated, 201);
      recordId = generated.body.id;
      expect(JSON.stringify(spy.mock.calls[0]![0].content)).toContain('95.0000%');
      expect(JSON.stringify(spy.mock.calls[0]![0].content)).toContain('OUTSIDE RANGE');
    } finally {
      spy.mockRestore();
    }
    await expect(inTx(userIds.sup!, () => client.query(`UPDATE prod.batch_records SET file_name = 'changed.pdf' WHERE id = $1`, [recordId])))
      .rejects.toThrow(/APPEND_ONLY/);
    await expect(inTx(userIds.sup!, () => client.query(`DELETE FROM prod.batch_records WHERE id = $1`, [recordId])))
      .rejects.toThrow(/APPEND_ONLY/);
    await expect(inTx(userIds.sup!, async () => {
      await history('prod.batch_records', recordId, 'CURRENT', 'SUPERSEDED', userIds.sup);
      await client.query(`UPDATE prod.batch_records SET status = 'SUPERSEDED' WHERE id = $1`, [recordId]);
    })).rejects.toThrow(/superseding a BMR requires a new version/);
    expect((await get('op', bmr(order))).body.items).toMatchObject([{ id: recordId, status: 'CURRENT' }]);
  });

  it('reviews and independently closes a yield deviation, then releases and dispatches the batch with reviewed QC and a current BMR', async () => {
    const { order, batchNo } = await batch();
    await output(order, '950');
    const lot = await lotOf(batchNo);
    const sample = await sampleOutput(lot.id);
    expectOk(await enterFgResult(sample));
    expectOk(await reviewFgResult(sample.requestId));
    expectError(await submit('sup', order), 422, 'YIELD_OUT_OF_RANGE');
    const process = await post('pdm', '/qa/deviations', {
      orderId: order, category: 'PROCESS', description: 'Separate process observation',
    });
    expectOk(process, 201);
    const unrelated = `/qa/deviations/${process.body.id}`;
    expectOk(await post('ipqa', `${unrelated}/review`, { impactAssessment: 'No additional quality impact', capa: 'Observe next run' }));
    expectOk(await post('qam', `${unrelated}/close`, { signature: sign('APPROVED') }));
    expectError(await submit('sup', order), 422, 'YIELD_OUT_OF_RANGE');
    const deviation = await post('pdm', '/qa/deviations', {
      orderId: order, lotId: lot.id, category: 'YIELD_OUT_OF_RANGE', description: 'Recorded packing yield was 95 percent',
    });
    expectOk(deviation, 201);
    expect(deviation.body).toMatchObject({ docNo: expect.stringMatching(/^DEV-\d{4}-\d{5}$/), status: 'OPEN' });
    const dev = `/qa/deviations/${deviation.body.id}`;
    expectError(await post('qam', `${dev}/close`, { signature: sign('APPROVED') }), 409, 'INVALID_TRANSITION');
    expectError(await submit('sup', order), 422, 'YIELD_OUT_OF_RANGE');
    const review = await post('ipqa', `${dev}/review`, {
      impactAssessment: 'Reviewed reconciliation and batch quality', capa: 'Verify packing setup before the next run',
    });
    expectOk(review);
    expect(review.body.status).toBe('UNDER_REVIEW');
    expectError(await post('pdm', `${dev}/close`, { signature: sign('APPROVED') }), 403, 'FORBIDDEN');
    expectError(await submit('sup', order), 422, 'YIELD_OUT_OF_RANGE');
    expectOk(await post('qam', `${dev}/close`, { signature: sign('APPROVED', 'Yield investigated and accepted') }));
    await expect(inTx(userIds.qam!, () => client.query(`UPDATE qa.deviations SET conclusion = 'Edited' WHERE id = $1`, [deviation.body.id])))
      .rejects.toThrow(/RECORD_LOCKED/);
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    expectError(await qaRelease(order), 422, 'BMR_REQUIRED');
    await expect(moveLotForTest(lot.id, 'RELEASED')).rejects.toThrow(/BMR_REQUIRED/);
    const spy = vi.spyOn(pdfmake, 'createPdf');
    try {
      expectOk(await create(order), 201);
      const contents = JSON.stringify(spy.mock.calls[0]![0].content);
      for (const value of [deviation.body.docNo, 'YIELD_OUT_OF_RANGE', 'CLOSED', 'Yield investigated and accepted']) {
        expect(contents).toContain(value);
      }
    } finally {
      spy.mockRestore();
    }
    expect((await get('qam', '/qa/batches')).body).toContainEqual(expect.objectContaining({
      orderId: order, checks: expect.objectContaining({ batchClosed: true, currentBmr: true, deviationsClosed: true, allReviewed: true }),
    }));
    const released = await qaRelease(order);
    expectOk(released);
    expect(released.body).toMatchObject({ status: 'RELEASED_FOR_SALE', lotStatus: 'RELEASED' });
    // The released lot carries its batch cost (conversion added at close); dispatch is valued at that cost.
    const adjustment = (await client.query<{ debit: string }>(
      `SELECT l.debit FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id = e.id
        WHERE e.event = 'FG_COST_ADJUSTMENT' AND e.source_type = 'PROD_ORDER' AND e.source_id = $1 AND l.debit > 0`, [order],
    )).rows;
    expect(adjustment).toHaveLength(1);
    expect(new Decimal(adjustment[0]!.debit).gt(0)).toBe(true);
    const unitCost = (await client.query<{ unit_cost: string }>('SELECT unit_cost FROM inv.lots WHERE id = $1', [lot.id])).rows[0]!.unit_cost;
    const customer = await inTx('1', async () => {
      const id = await one(`INSERT INTO master.customers (code,name,ntn,status) VALUES ('M7-DSP','M7 Dispatch','7654321','ACTIVE') RETURNING id`);
      await history('master.customers', id, null, 'ACTIVE');
      return id;
    });
    const store = await actorOf('store');
    await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
      const movement = await postMovement(tx, store, {
        type: 'DISPATCH', lotId: lot.id, locationId: ids.fgLoc!, qty: '2', customerId: customer,
        date: TODAY, refDocType: 'TEST_DELIVERY', refDocId: order,
      });
      expect(movement.qty).toBe('-2.0000');
      expect(movement.value).toBe(new Decimal(unitCost).mul(2).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).neg().toFixed(2));
      await postStockJournal(tx, store, { movements: [movement], narration: 'QA released dispatch' });
      const firstReturn = await createReturnLot(tx, store, { originalLotId: lot.id });
      const secondReturn = await createReturnLot(tx, store, { originalLotId: lot.id });
      ids.m7Return1 = firstReturn.id;
      ids.m7Return2 = secondReturn.id;
    });
    expectError(await post('qam', `/qa/return-lots/${ids.m7Return1}/release`, { signature: sign('RELEASED', '') }), 400, 'VALIDATION_FAILED');
    const accepted = await post('qam', `/qa/return-lots/${ids.m7Return1}/release`, { signature: sign('RELEASED', 'Reviewed return condition') });
    expectOk(accepted);
    expect(accepted.body.lotStatus).toBe('RELEASED');
    const rejected = await post('qam', `/qa/return-lots/${ids.m7Return2}/reject`, { signature: sign('REJECTED') });
    expectOk(rejected);
    expect(rejected.body.lotStatus).toBe('REJECTED');
    await glEqualsLedger();
  });

  it('refuses false QA release checklists, unclosed batch in the DB, and a QC signer acting as QA', async () => {
    const { order, batchNo } = await batch();
    await output(order, '990');
    const lot = await lotOf(batchNo);
    const sample = await sampleOutput(lot.id);
    expectError(await qaRelease(order, 'qcm'), 403, 'FORBIDDEN');
    expectError(await qaRelease(order), 422, 'BATCH_NOT_CLOSED');
    await expect(inTx(userIds.qam!, async () => {
      const signature = await one(
        `INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
         SELECT id, username, full_name, 'RELEASED', 'Release review', 'inv.lots', $2 FROM core.users WHERE id = $1 RETURNING id`,
        [userIds.qam, lot.id],
      );
      await client.query(
        `INSERT INTO core.status_history (entity_table,entity_id,from_status,to_status,actor_id,esign_id)
         VALUES ('inv.lots',$1,'UNDER_TEST','RELEASED',$2,$3)`, [lot.id, userIds.qam, signature],
      );
      await client.query(`UPDATE inv.lots SET status = 'RELEASED' WHERE id = $1`, [lot.id]);
    })).rejects.toThrow(/BATCH_NOT_CLOSED/);
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    const open = await post('qaReviewer', '/qa/deviations', { orderId: order, category: 'PROCESS', description: 'Unexpected process observation' });
    expectOk(open, 201);
    expectError(await qaRelease(order), 422, 'OPEN_DEVIATIONS');
    await expect(moveLotForTest(lot.id, 'RELEASED')).rejects.toThrow(/OPEN_DEVIATIONS/);
    expectOk(await post('ipqa', `/qa/deviations/${open.body.id}/review`, { impactAssessment: 'No batch quality impact found', capa: 'Observe next run' }));
    expectError(await post('qaReviewer', `/qa/deviations/${open.body.id}/close`, { signature: sign('APPROVED') }), 403, 'SEGREGATION_OF_DUTIES');
    expectOk(await post('qam', `/qa/deviations/${open.body.id}/close`, { signature: sign('APPROVED') }));
    expectOk(await create(order), 201);
    expectError(await qaRelease(order), 422, 'QC_RESULTS_INCOMPLETE');
    await expect(moveLotForTest(lot.id, 'RELEASED')).rejects.toThrow(/QC_RESULTS_INCOMPLETE/);
    expectOk(await enterFgResult(sample));
    expectError(await qaRelease(order), 422, 'QC_RESULTS_NOT_REVIEWED');
    await expect(moveLotForTest(lot.id, 'RELEASED')).rejects.toThrow(/QC_RESULTS_NOT_REVIEWED/);
    expectOk(await reviewFgResult(sample.requestId, 'qaReviewer'));
    expectError(await qaRelease(order, 'qaReviewer'), 403, 'SEGREGATION_OF_DUTIES');
    expectOk(await qaRelease(order));
  });

  it('refuses release while OOS is open and lets QA reject the batch after investigation', async () => {
    const { order, batchNo } = await batch();
    await output(order, '990');
    const sample = await sampleOutput((await lotOf(batchNo)).id);
    expectOk(await enterFgResult(sample, false));
    expectOk(await reviewFgResult(sample.requestId));
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    expectOk(await create(order), 201);
    expectError(await qaRelease(order), 422, 'OOS_OPEN');
    expectError(await qaReject(order), 422, 'OOS_OPEN');
    const oos = await one('SELECT id FROM qc.oos_investigations WHERE sample_request_id = $1', [sample.requestId]);
    expectOk(await post('qcm', `/qc/oos/${oos}/close`, { outcome: 'CONFIRMED', signature: sign('APPROVED', 'Failure confirmed by investigation') }));
    expectError(await qaRelease(order), 422, 'QC_TEST_FAILED');
    const rejected = await qaReject(order);
    expectOk(rejected);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', lotStatus: 'REJECTED' });
  });

  it('keeps the lot on HOLD after invalidation and retest until the independent QA decision', async () => {
    const { order, batchNo } = await batch();
    await output(order, '990');
    const lot = await lotOf(batchNo);
    const sample = await sampleOutput(lot.id);
    expectOk(await enterFgResult(sample, false));
    expectOk(await reviewFgResult(sample.requestId));
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    expectOk(await create(order), 201);
    const oos = await one('SELECT id FROM qc.oos_investigations WHERE sample_request_id = $1', [sample.requestId]);
    expectOk(await post('qcm', `/qc/oos/${oos}/close`, {
      outcome: 'INVALIDATED', causeCategory: 'LAB_ERROR', causeDescription: 'The original reference standard was incorrect',
      signature: sign('APPROVED', 'Invalidated with documented cause'),
    }));
    expectError(await qaRelease(order), 422, 'QC_RESULTS_INCOMPLETE');
    const failed = await one('SELECT id FROM qc.results WHERE sample_request_id = $1', [sample.requestId]);
    expectOk(await post('qc', `/qc/samples/${sample.requestId}/results/${failed}/retest`, {
      textValue: 'Matches reference', complies: true, reason: 'Retest using the correct reference standard',
    }));
    expectError(await qaRelease(order), 422, 'QC_RESULTS_NOT_REVIEWED');
    expectOk(await reviewFgResult(sample.requestId));
    expect((await get('qam', '/qa/batches')).body).toContainEqual(expect.objectContaining({ orderId: order, lotStatus: 'HOLD' }));
    expectOk(await qaRelease(order));
    const history = await client.query(`SELECT from_status, to_status, actor_id FROM core.status_history
      WHERE entity_table = 'inv.lots' AND entity_id = $1 AND to_status IN ('UNDER_TEST','RELEASED') ORDER BY id`, [lot.id]);
    expect(history.rows.slice(-2)).toEqual([
      { from_status: 'HOLD', to_status: 'UNDER_TEST', actor_id: userIds.qam },
      { from_status: 'UNDER_TEST', to_status: 'RELEASED', actor_id: userIds.qam },
    ]);
  });

  it.each([
    ['the output doer', 'qaOutputDoer'],
    ['the output checker', 'qaOutputChecker'],
    ['the batch close approver', 'qaCloser'],
    ['the QC analyst', 'qaAnalyst'],
  ] as const)('refuses %s as the QA releaser', async (_label, actor) => {
    const { order, batchNo } = await batch();
    await output(order, '990', actor === 'qaOutputDoer' ? actor : 'op', actor === 'qaOutputChecker' ? actor : 'sup2');
    const sample = await sampleOutput((await lotOf(batchNo)).id);
    expectOk(await enterFgResult(sample, true, actor === 'qaAnalyst' ? actor : 'qc'));
    expectOk(await reviewFgResult(sample.requestId));
    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide(actor === 'qaCloser' ? actor : 'pdm', submitted.body.approvalId, 'approve'));
    expectOk(await create(order), 201);
    expectError(await qaRelease(order, actor), 403, 'SEGREGATION_OF_DUTIES');
    expectOk(await qaRelease(order));
  });
});

describe('cost rates per production line (Finance Manager, fin.cost_rate.manage)', () => {
  const rate = (over: Body = {}) => ({ productionLineId: ids.line, effectiveFrom: TODAY, machineRate: '500', labourRate: '200', overheadPct: '10', ...over });

  it('a stage cost is machine h × rate + labour h × rate, overhead % on the rounded sum (half-up, 2 decimals)', () => {
    expect(stageCost('1', '2', { machineRate: '500', labourRate: '200', overheadPct: '10' })).toEqual({
      machine: new Decimal('500.00'),
      labour: new Decimal('400.00'),
      overhead: new Decimal('90.00'),
    });
    const odd = stageCost('0.3333', '1.5', { machineRate: '100.005', labourRate: '33.333333', overheadPct: '12.5' });
    expect([odd.machine.toFixed(2), odd.labour.toFixed(2), odd.overhead.toFixed(2)]).toEqual(['33.33', '50.00', '10.42']);
  });

  it('only the Finance Manager keeps rates; not in the past; one per line and day', async () => {
    expectError(await post('pdm', '/fin/cost-rates', rate()), 403, 'FORBIDDEN');
    expectError(await post('sup', '/fin/cost-rates', rate()), 403, 'FORBIDDEN');
    expectError(await post('fm', '/fin/cost-rates', rate({ effectiveFrom: addDays(TODAY, -1) })), 400, 'VALIDATION_FAILED');
    expectError(await post('fm', '/fin/cost-rates', rate({ machineRate: '-1' })), 400, 'VALIDATION_FAILED');
    const created = await post('fm', '/fin/cost-rates', rate());
    expectOk(created, 201);
    expect(created.body).toMatchObject({ lineCode: 'COMP-1', machineRate: '500.000000', labourRate: '200.000000', overheadPct: '10.0000', inForce: true, locked: true });
    ids.rateToday = created.body.id;
    expectError(await post('fm', '/fin/cost-rates', rate()), 409, 'ALREADY_EXISTS');
  });

  it('a future rate is corrected; a rate in force never changes (COST_RATE_IN_FORCE, service and DB)', async () => {
    const future = await post('fm', '/fin/cost-rates', rate({ effectiveFrom: addDays(TODAY, 30), machineRate: '550' }));
    expectOk(future, 201);
    expect(future.body).toMatchObject({ inForce: false, locked: false });
    const fixed = await call('patch', 'fm', `/fin/cost-rates/${future.body.id}`, { machineRate: '600', labourRate: '210', overheadPct: '12' });
    expectOk(fixed);
    expect(fixed.body.machineRate).toBe('600.000000');
    expectError(await call('patch', 'fm', `/fin/cost-rates/${ids.rateToday}`, { machineRate: '1', labourRate: '1', overheadPct: '1' }), 409, 'COST_RATE_IN_FORCE');
    await expect(inTx(userIds.fm!, () => client.query(`UPDATE fin.cost_rates SET machine_rate = 1 WHERE id = $1`, [ids.rateToday]))).rejects.toThrow(/COST_RATE_IN_FORCE/);
    await expect(inTx(userIds.fm!, () => client.query(`DELETE FROM fin.cost_rates WHERE id = $1`, [ids.rateToday]))).rejects.toThrow();
    await expect(
      inTx(userIds.fm!, () =>
        client.query(`INSERT INTO fin.cost_rates (production_line_id, effective_from, machine_rate, labour_rate, overhead_pct) VALUES ($1, $2, 1, 1, 1)`, [
          ids.line,
          addDays(TODAY, -3),
        ]),
      ),
    ).rejects.toThrow(/never in the past/);
    // Production reads the rates.
    expectOk(await get('pdm', `/fin/cost-rates?productionLineId=${ids.line}`));
  });
});

describe('batch close: Supervisor submits, Production Manager approves with e-signature', () => {
  beforeAll(async () => {
    // Plan 10 kg; 9 kg issued (112.50), 1 kg stays reserved until the close.
    const b = await runBatch(ids.product!, [[ids.lot!, '9']]);
    ids.order = b.order;
    ids.batchNo = b.batchNo;
  });

  it('refusals before submit: no verified output, the Operator, a line without a rate, yield out of range (service and DB)', async () => {
    expectError(await submit('sup', ids.order!), 422, 'OUTPUT_NOT_VERIFIED');
    await output(ids.order!, '990');
    expectError(await submit('op', ids.order!), 403, 'FORBIDDEN');
    expectError(await submit('pdm', ids.order!), 403, 'FORBIDDEN');
    // A batch run on PACK-1, which has no rate.
    const noRate = await runBatch(ids.product!, [[ids.lot!, '10']], ids.line2);
    await output(noRate.order, '1000');
    expectError(await submit('sup', noRate.order), 422, 'COST_RATE_MISSING');
    expect((await get('sup', `/prod/orders/${noRate.order}/close`)).body.blockers).toEqual([`No cost rate in force on ${TODAY.split('-').reverse().join('-')} for line(s) PACK-1`]);
    // Yield 95 % (range 98–101): a deviation is needed first (M7).
    const low = await runBatch(ids.product!, [[ids.lot!, '10']]);
    await output(low.order, '950');
    expectError(await submit('sup', low.order), 422, 'YIELD_OUT_OF_RANGE');
    ids.lowOrder = low.order;
  });

  it('preview: materials net of returns + conversion at the rate in force; the adjustment onto the FG lot', async () => {
    const res = await get('sup', `/prod/orders/${ids.order}/close`);
    expectOk(res);
    expect(res.body).toMatchObject({ status: 'IN_PROCESS', blockers: [], approvalId: null, closed: null });
    expect(res.body.preview).toMatchObject({
      isToll: false,
      materialsCost: '112.50',
      machineCost: '1000.00',
      labourCost: '800.00',
      overheadCost: '180.00',
      conversionCost: '1980.00',
      batchCost: '2092.50',
      outputValue: '112.50',
      fgAdjustment: '1980.00',
      varianceValue: '0.00',
      tollCost: '0.00',
    });
    expect(res.body.preview.resources).toHaveLength(2);
    expect(res.body.preview.resources[0]).toMatchObject({ stageNo: 1, lineCode: 'COMP-1', machineHours: '1.0000', labourHours: '2.0000', costRateId: ids.rateToday, machineCost: '500.00' });
  });

  it('submit opens one BATCH_CLOSE approval; the requester and another Supervisor cannot approve; a rejection keeps the batch IN_PROCESS', async () => {
    const res = await submit('sup', ids.order!);
    expectOk(res);
    expect(res.body).toMatchObject({ approvalStatus: 'PENDING', status: 'IN_PROCESS' });
    expect(res.body.blockers).toEqual(["The close waits for the Production Manager's approval"]);
    expectError(await submit('sup2', ids.order!), 409, 'ALREADY_EXISTS');
    expectError(await decide('sup', res.body.approvalId, 'approve'), 403, 'SEGREGATION_OF_DUTIES');
    expectError(await decide('sup2', res.body.approvalId, 'approve'), 403, 'FORBIDDEN');
    expectOk(await decide('pdm', res.body.approvalId, 'reject', 'Hours on packing look wrong'));
    expect(await statusOf(ids.order!)).toBe('IN_PROCESS');
    expect(await journal(ids.order!, 'CONVERSION_ABSORB')).toEqual([]);
  });

  it('the DB refuses IN_PROCESS → AWAITING_QA without a close, and a close that is not the batch\'s own record', async () => {
    await expect(
      inTx(userIds.pdm!, async () => {
        await history('prod.production_orders', ids.order!, 'IN_PROCESS', 'AWAITING_QA', userIds.pdm);
        await client.query(`UPDATE prod.production_orders SET status = 'AWAITING_QA' WHERE id = $1`, [ids.order]);
      }),
    ).rejects.toThrow(/through its batch close/);
    const approval = (await client.query<{ id: string }>(`SELECT max(id)::text AS id FROM core.approvals WHERE doc_type = 'BATCH_CLOSE'`)).rows[0]!.id;
    const lot = (await lotOf(ids.batchNo!)).id;
    await expect(
      inTx(userIds.pdm!, () =>
        client.query(
          `INSERT INTO prod.batch_closes (order_id, approval_id, lot_id, close_date, is_toll, materials_cost, machine_cost, labour_cost, overhead_cost,
             conversion_cost, batch_cost, output_value, fg_adjustment, variance_value, toll_cost)
           VALUES ($1, $2, $3, $4, false, 100, 0, 0, 0, 0, 100, 112.50, -12.50, 0, 0)`,
          [ids.order, approval, lot, TODAY],
        ),
      ),
    ).rejects.toThrow(/materials cost/);
  });

  it('the Production Manager approves: conversion absorbed, cost onto the FG lot, reservations freed, AWAITING_QA, WIP zero, GL = ledger', async () => {
    const res = await submit('sup2', ids.order!);
    expectOk(res);
    const approved = await decide('pdm', res.body.approvalId, 'approve');
    expectOk(approved);
    expect(approved.body.status).toBe('APPROVED');
    expect(await statusOf(ids.order!)).toBe('AWAITING_QA');
    expect(await journal(ids.order!, 'CONVERSION_ABSORB')).toEqual([
      ['1320', '1980.00', '0.00'],
      ['5300', '0.00', '800.00'],
      ['5310', '0.00', '1180.00'],
    ]);
    expect(await journal(ids.order!, 'FG_COST_ADJUSTMENT')).toEqual([
      ['1310', '1980.00', '0.00'],
      ['1320', '0.00', '1980.00'],
    ]);
    const lot = await lotOf(ids.batchNo!);
    // 2092.50 ÷ 990 = 2.113636...
    expect(lot).toMatchObject({ unit_cost: '2.113636', closed: true });
    expect(await lotValue(lot.id)).toBe('2092.50');
    expect(await wipOf(ids.order!)).toBe('0.00');
    const reserved = await client.query<{ q: string }>(`SELECT COALESCE(sum(qty), 0)::text AS q FROM inv.stock_reservations WHERE ref_doc_type = 'PROD_ORDER' AND ref_doc_id = $1`, [ids.order]);
    expect(new Decimal(reserved.rows[0]!.q).toFixed(4)).toBe('0.0000');
    const close = await get('sup', `/prod/orders/${ids.order}/close`);
    expect(close.body).toMatchObject({ status: 'AWAITING_QA', approvalStatus: 'APPROVED', preview: null });
    expect(close.body.closed).toMatchObject({ batchCost: '2092.50', fgAdjustment: '1980.00', closeDate: TODAY, closedBy: userIds.pdm, lotId: lot.id });
    expect(close.body.closed.resources.map((r: Body) => [r.stageNo, r.machineCost, r.labourCost, r.overheadCost])).toEqual([
      [1, '500.00', '400.00', '90.00'],
      [2, '500.00', '400.00', '90.00'],
    ]);
    const hist = await client.query(`SELECT from_status, to_status, actor_id::text FROM core.status_history WHERE entity_table = 'prod.production_orders' AND entity_id = $1 ORDER BY id DESC LIMIT 1`, [ids.order]);
    expect(hist.rows[0]).toEqual({ from_status: 'IN_PROCESS', to_status: 'AWAITING_QA', actor_id: userIds.pdm });
    await glEqualsLedger();
    // Final: never closed again, never changed (DB).
    expectError(await submit('sup', ids.order!), 409, 'INVALID_TRANSITION');
    await expect(inTx(userIds.pdm!, () => client.query(`UPDATE prod.batch_closes SET batch_cost = 0 WHERE order_id = $1`, [ids.order]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(inTx(userIds.pdm!, () => client.query(`DELETE FROM prod.batch_closes WHERE order_id = $1`, [ids.order]))).rejects.toThrow();
  });
});

describe('FG lot empty at close (LOT_EMPTY) and toll batches', () => {
  it('own batch whose FG lot left before close: batch cost − value at output → production variance (owner Q11)', async () => {
    const b = await runBatch(ids.product!, [[ids.lot!, '10']]);
    await output(b.order, '1000');
    const lot = await lotOf(b.batchNo);
    // QC takes the whole lot as samples before the close.
    const qc = await actorOf('qc');
    await withTransaction({ userId: qc.userId, companyId: '1' }, async (tx) => {
      const m = await postMovement(tx, qc, { type: 'SAMPLE_ISSUE', lotId: lot.id, locationId: ids.fgLoc!, qty: '1000', date: TODAY, refDocType: 'QC_SAMPLE', refDocId: '999', reasonCode: 'TEST' });
      await postStockJournal(tx, qc, { movements: [m], narration: 'Test sample' });
    });
    const res = await submit('sup', b.order);
    expectOk(res);
    expect((await get('sup', `/prod/orders/${b.order}/close`)).body.blockers).toEqual(["The close waits for the Production Manager's approval"]);
    expectOk(await decide('pdm', res.body.approvalId, 'approve'));
    expect(await statusOf(b.order)).toBe('AWAITING_QA');
    expect(await journal(b.order, 'PRODUCTION_VARIANCE')).toEqual([
      ['5500', '1980.00', '0.00'],
      ['1320', '0.00', '1980.00'],
    ]);
    expect(await journal(b.order, 'FG_COST_ADJUSTMENT')).toEqual([]);
    expect(await lotOf(b.batchNo)).toMatchObject({ closed: true });
    expect(await lotValue(lot.id)).toBe('0.00');
    expect(await wipOf(b.order)).toBe('0.00');
    const row = await client.query(`SELECT variance_value::text, fg_adjustment::text FROM prod.batch_closes WHERE order_id = $1`, [b.order]);
    expect(row.rows[0]).toEqual({ variance_value: '1980.00', fg_adjustment: '0.00' });
    await glEqualsLedger();
  });

  it('toll batch: ALBERT material + conversion → cost of toll manufacturing; the toll FG lot stays at zero (owner 2026-12-01)', async () => {
    // CUSTOMER line 10 kg from the customer's lot (zero value); ALBERT line 4 kg from company stock (4 × 12.50 = 50.00).
    const b = await runBatch(ids.productToll!, [
      [ids.tollLot!, '10'],
      [ids.lot2!, '4'],
    ]);
    await output(b.order, '1000');
    const preview = (await get('sup', `/prod/orders/${b.order}/close`)).body.preview;
    expect(preview).toMatchObject({ isToll: true, materialsCost: '50.00', conversionCost: '1980.00', batchCost: '2030.00', outputValue: '0.00', fgAdjustment: '0.00', tollCost: '2030.00' });
    expect(await wipOf(b.order)).toBe('50.00');
    const res = await submit('sup', b.order);
    expectOk(res);
    expectOk(await decide('pdm', res.body.approvalId, 'approve'));
    expect(await statusOf(b.order)).toBe('AWAITING_QA');
    expect(await journal(b.order, 'CONVERSION_ABSORB')).toEqual([
      ['1320', '1980.00', '0.00'],
      ['5300', '0.00', '800.00'],
      ['5310', '0.00', '1180.00'],
    ]);
    expect(await journal(b.order, 'TOLL_BATCH_COST')).toEqual([
      ['5600', '2030.00', '0.00'],
      ['1320', '0.00', '2030.00'],
    ]);
    expect(await journal(b.order, 'FG_COST_ADJUSTMENT')).toEqual([]);
    const lot = await lotOf(b.batchNo);
    expect(lot).toMatchObject({ owner_type: 'CUSTOMER', unit_cost: '0.000000', closed: true });
    expect(await lotValue(lot.id)).toBe('0.00');
    expect(await wipOf(b.order)).toBe('0.00');
    await glEqualsLedger();
  });

  it('the batch with yield out of range is still refused at close (no deviation path until M7)', async () => {
    expect((await get('sup', `/prod/orders/${ids.lowOrder}/close`)).body.blockers[0]).toMatch(/outside 98\.0000–101\.0000 %/);
    expectError(await submit('sup', ids.lowOrder!), 422, 'YIELD_OUT_OF_RANGE');
  });
});

// Build-plan Done-when for M6 (release blocked if any material is not approved; API quantity from an assay of 98.2 %)
// and M7 (unreleased FG cannot be picked; QA release blocked by an open deviation), on one batch from GRN to release.
describe('M6 and M7 Done when, end to end', () => {
  const fgStatus = async (lotId: string) => (await client.query<{ status: string }>('SELECT status FROM inv.lots WHERE id = $1', [lotId])).rows[0]!.status;
  const pick = async (lotId: string, itemId: string) => {
    const store = await actorOf('store');
    return withTransaction({ userId: store.userId, companyId: '1' }, (tx) => reserveDeliveryPick(tx, store, {
      lotId, qty: '1', refDocType: 'DELIVERY_ORDER', refDocId: '1', itemId, ownerCustomerId: null,
    })).then(() => 'OK', (err: { code?: string; message?: string }) => `${err.code ?? 'ERROR'}: ${err.message ?? ''}`);
  };
  // The engine's lot check refuses first (an UNDER_TEST FG lot), before any delivery is looked at.
  const unreleased = /^LOT_NOT_RELEASED: Lot .* is UNDER_TEST; only RELEASED finished goods/;

  it('M6: release waits for QC approval of the API lot; API quantity from its 98.2 % assay; the FG lot is left to QA', async () => {
    const api = await item('API-DW', 'API', ids.kg!, null, true);
    const filler = await item('FILLER-DW', 'EXCIPIENT', ids.kg!);
    const fgItem = await item('FG-DW', 'FG', ids.tab!, 24);
    ids.dwFgItem = fgItem;
    ids.dwProduct = await product(fgItem);
    await approveFgSpec(fgItem);
    const spec = await post('qc', '/qc/specs', { itemId: api });
    expectOk(spec, 201);
    expectOk(await call('put', 'qc', `/qc/specs/${spec.body.id}/tests`, {
      tests: [{ name: 'Assay', resultType: 'NUMERIC', minValue: '98', maxValue: '102', unit: '%', isAssay: true }],
    }));
    expectOk(await post('qc', `/qc/specs/${spec.body.id}/submit`));
    expectOk(await post('qcm', `/qc/specs/${spec.body.id}/approve`, { signature: sign('APPROVED') }));
    await approvedFormula(ids.dwProduct, [
      { itemId: api, qtyPerBatch: '10', uomId: ids.kg, isApi: true, assayBasis: 'AS_IS' },
      { itemId: filler, qtyPerBatch: '50', uomId: ids.kg, isFiller: true },
    ], [{ name: 'DW Compression', lineClearanceRequired: true, ipcRequired: true }]);
    const line = await post('pdm', '/master/production-lines', { code: 'DW-LINE', name: 'Done-when line' });
    expectOk(line, 201);
    ids.dwLine = line.body.id;
    expectOk(await post('fm', '/fin/cost-rates', { productionLineId: ids.dwLine, effectiveFrom: TODAY, machineRate: '500', labourRate: '200', overheadPct: '10' }), 201);

    // GRN of the QC-required API: QUARANTINE with its sample request; the filler (no QC) is APPROVED at receipt.
    const store = await actorOf('store');
    const apiLot = await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
      const lot = await createLot(tx, store, { source: 'GRN', itemId: api, lotNo: 'DW-API-1', unitCost: '12.5', expiryDate: addDays(TODAY, 700) });
      const m = await postMovement(tx, store, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty: '500', date: TODAY, refDocType: 'GRN', refDocId: String(++seq) });
      await postStockJournal(tx, store, { movements: [m], narration: 'Done-when receipt' });
      const sample = await requestSample(tx, store, { lotId: lot.id, source: 'GRN', refDocId: String(seq) });
      return { id: lot.id, status: lot.status, requestId: sample.id };
    });
    expect(apiLot.status).toBe('QUARANTINE');
    const fillerLot = await receive(filler, '1000');

    // Release blocked while the API is held only in a lot that is not approved; nothing reserved, still PLANNED.
    const o = await post('planner', '/prod/orders', { productId: ids.dwProduct, plannedDate: TODAY, batchSize: '1000' });
    expectOk(o, 201);
    const order = o.body.id as string;
    const blocked = await get('planner', `/prod/orders/${order}/release-check`);
    expect([blocked.body.canRelease, blocked.body.problems.map((p: Body) => p.code)]).toEqual([false, ['MATERIAL_NOT_AVAILABLE']]);
    expectError(await post('planner', `/prod/orders/${order}/release`), 422, 'MATERIAL_NOT_AVAILABLE');
    expect(await statusOf(order)).toBe('PLANNED');
    expect((await client.query(`SELECT 1 FROM inv.stock_reservations WHERE ref_doc_type = 'PROD_ORDER' AND ref_doc_id = $1`, [order])).rows).toEqual([]);

    // QC: sample, assay 98.2 %, review, approve: the lot carries the assay it was approved at.
    const taken = await request(app).post(`/api/v1/qc/samples/${apiLot.requestId}/take`)
      .set('Authorization', `Bearer ${tokens.qc}`).set('Idempotency-Key', 'm6-done-when-sample')
      .send({ locationId: ids.loc, testQty: '1' });
    expectOk(taken);
    expectOk(await post('qc', `/qc/samples/${apiLot.requestId}/results`, { results: [{ specTestId: taken.body.tests[0].id, numericValue: '98.2' }] }));
    expectOk(await post('qcm', `/qc/samples/${apiLot.requestId}/review`, { signature: sign('REVIEWED') }));
    const approved = await post('qcm', `/qc/lots/${apiLot.id}/approve`, { signature: sign('APPROVED') });
    expectOk(approved);
    expect(approved.body.lotStatus).toBe('APPROVED');

    // API = 10 kg × 100 / 98.2 = 10.1833 kg; the filler gives up the excess: 60 − 10.1833 = 49.8167 kg.
    const released = await post('planner', `/prod/orders/${order}/release`);
    expectOk(released);
    expect(released.body.materials.map((m: Body) => m.adjustedQty)).toEqual(['10.1833', '49.8167']);
    await workBatch(order, [['DW-API-1', '10.1833'], [fillerLot, '49.8167']], ids.dwLine!);
    await output(order, '990');
    const fg = await lotOf(o.body.batchNo as string);
    expect(await fgStatus(fg.id)).toBe('QUARANTINE');
    const sample = await sampleOutput(fg.id);
    expectOk(await enterFgResult(sample));
    expectOk(await reviewFgResult(sample.requestId));
    expectError(await post('qcm', `/qc/lots/${fg.id}/approve`, { signature: sign('APPROVED') }), 422, 'FG_LOT_QA_DECIDES');
    expect(await fgStatus(fg.id)).toBe('UNDER_TEST');

    const submitted = await submit('sup', order);
    expectOk(submitted);
    expectOk(await decide('pdm', submitted.body.approvalId, 'approve'));
    expect(await statusOf(order)).toBe('AWAITING_QA');
    expect(await wipOf(order)).toBe('0.00');
    await glEqualsLedger();
    ids.dwOrder = order;
    ids.dwLot = fg.id;
  });

  it('M7: the unreleased FG lot cannot be picked; QA release waits for the open deviation to close', async () => {
    const order = ids.dwOrder!;
    const lotId = ids.dwLot!;
    expect(await pick(lotId, ids.dwFgItem!)).toMatch(unreleased);
    expectOk(await post('sup', `/prod/orders/${order}/bmr`, {}), 201);
    const deviation = await post('pdm', '/qa/deviations', { orderId: order, category: 'PROCESS', description: 'Compression speed changed mid-batch' });
    expectOk(deviation, 201);
    expectError(await qaRelease(order), 422, 'OPEN_DEVIATIONS');
    await expect(moveLotForTest(lotId, 'RELEASED')).rejects.toThrow(/OPEN_DEVIATIONS/);
    expect(await fgStatus(lotId)).toBe('UNDER_TEST');
    expect(await pick(lotId, ids.dwFgItem!)).toMatch(unreleased);

    expectOk(await post('ipqa', `/qa/deviations/${deviation.body.id}/review`, { impactAssessment: 'Within validated range', capa: 'Lock the speed setting' }));
    expectOk(await post('qam', `/qa/deviations/${deviation.body.id}/close`, { signature: sign('APPROVED') }));
    const released = await qaRelease(order);
    expectOk(released);
    expect(released.body).toMatchObject({ status: 'RELEASED_FOR_SALE', lotStatus: 'RELEASED' });
    // Released: the lot check passes (a pick now needs only its delivery, 0062), and the lot can be dispatched.
    expect(await pick(lotId, ids.dwFgItem!)).not.toMatch(unreleased);
    const customer = await inTx('1', async () => {
      const id = await one(`INSERT INTO master.customers (code,name,ntn,status) VALUES ('M7-DW','M7 Done when','7654322','ACTIVE') RETURNING id`);
      await history('master.customers', id, null, 'ACTIVE');
      return id;
    });
    const store = await actorOf('store');
    await withTransaction({ userId: store.userId, companyId: '1' }, async (tx) => {
      const movement = await postMovement(tx, store, {
        type: 'DISPATCH', lotId, locationId: ids.fgLoc!, qty: '10', customerId: customer, date: TODAY, refDocType: 'TEST_DELIVERY', refDocId: order,
      });
      await postStockJournal(tx, store, { movements: [movement], narration: 'Released dispatch' });
    });
    await glEqualsLedger();
  });
});
