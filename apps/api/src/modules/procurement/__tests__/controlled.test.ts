// Controlled substances (API-06, owner 2026-12-05; 0109): annual quotas (QA Manager), POs refused over the remaining
// quota at submit and approval, GRNs refused over the quota at posting, no quota → refused, the quota report and the
// register of receipts, issues and balance per lot from the stock ledger; service and database refusals.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { createGrnThroughGate } from '../../../test/gate-pass-fixtures';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { orderAgainstRequisition } from '../../../test/purchase-order-fixtures';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const PO_DATE = '2026-11-02';
const GRN_DATE = '2026-11-04';
let keyNo = 0;

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const act = (who: string, url: string, body?: object) => call(who, 'post', url, body).set('Idempotency-Key', `cs-test-${++keyNo}`);
function expectError(res: request.Response, status: number, code: string): void {
  expect({ status: res.status, code: (res.body as { error?: { code?: string } }).error?.code }, JSON.stringify(res.body)).toEqual({ status, code });
}
const sign = { signature: { password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Checked against the quota' } };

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
const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor: string) =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [table, id, from, to, actor]);
/** The DB error message of a statement run as `userId` (null when it committed). */
const dbError = (userId: string, statement: string, params: unknown[] = []) =>
  inTx(userId, () => client.query(statement, params)).then(() => null, (err: Error) => err.message);

async function item(code: string, controlled: boolean): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, is_controlled) VALUES ($1, $1, 'API', $2, $3, 'DRAFT', $4) RETURNING id`,
      [code, ids.category, ids.uom, controlled],
    );
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  await inTx(users.qa!, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', users.qa!);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  const source = await inTx(users.buyer!, async () => {
    const s = await one(
      `INSERT INTO master.approved_sources (vendor_id, item_id, manufacturer, manufacturing_site, status) VALUES ($1, $2, 'Maker Ltd', 'Site A', 'PENDING') RETURNING id`,
      [ids.vendor, id],
    );
    await history('master.approved_sources', s, null, 'PENDING', users.buyer!);
    return s;
  });
  await inTx(users.qa!, async () => {
    await history('master.approved_sources', source, 'PENDING', 'APPROVED', users.qa!);
    await client.query(`UPDATE master.approved_sources SET status = 'APPROVED' WHERE id = $1`, [source]);
  });
  ids[`${code}:source`] = source;
  return id;
}

/** A DRAFT PO of `qty` of the item. */
async function draftPo(itemId: string, qty: string): Promise<{ id: string; lineId: string }> {
  const res = await orderAgainstRequisition(app, tokens.buyer!, {
    poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR', lines: [{ itemId, qty, unitPrice: '100' }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.id, lineId: res.body.lines[0].id };
}
const submit = (poId: string) => call('buyer', 'post', `/purch/pos/${poId}/submit`);
async function approve(poId: string) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM core.approvals WHERE doc_table = 'purch.purchase_orders' AND doc_id = $1 ORDER BY id DESC LIMIT 1`, [poId]);
  return call('pm', 'post', `/core/approvals/${rows[0]!.id}/approve`, sign);
}
async function grn(po: { id: string; lineId: string }, code: string, qty: string) {
  const res = await createGrnThroughGate(app, tokens.store!, {
    poId: po.id, grnDate: GRN_DATE, locationId: ids.loc,
    lines: [{ poLineId: po.lineId, qty, approvedSourceId: ids[`${code}:source`], mfrBatchNo: `MB-${++keyNo}`, mfgDate: '2026-06-01', expiryDate: '2028-05-31', retestDate: '2027-05-31' }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
const report = async (who = 'buyer') => {
  const res = await call(who, 'get', '/purch/controlled-quotas/report?year=2026');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { itemCode: string; quotaQty: string | null; received: string; openOrders: string; remaining: string | null; usedPct: string | null }[];
};

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['buyer', ['PURCHASE_OFFICER']],
    ['pm', ['PURCHASE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['op', ['PRODUCTION_OPERATOR']],
    ['analyst', ['QC_ANALYST']],
  ] as const) {
    users[name] = await createTestUser({ username: `cs_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `cs_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(mappedCategorySql('API', 'Active ingredients'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'QUAR', 'Quarantine bay') RETURNING id`, [wh]);
  });
  ids.vendor = await inTx(users.buyer!, async () => {
    const v = await one(`INSERT INTO master.vendors (code, name, ntn, is_foreign, country, currency, status) VALUES ('V-1', 'V-1', '1234567', false, 'PK', 'PKR', 'DRAFT') RETURNING id`);
    await history('master.vendors', v, null, 'DRAFT', users.buyer!);
    return v;
  });
  await inTx(users.pm!, async () => {
    await history('master.vendors', ids.vendor!, 'DRAFT', 'ACTIVE', users.pm!);
    await client.query(`UPDATE master.vendors SET status = 'ACTIVE' WHERE id = $1`, [ids.vendor]);
  });
  ids.cs = await item('CS-1', true);
  ids.cs2 = await item('CS-2', true);
  ids.plain = await item('API-2', false);
});

afterAll(async () => {
  await client.end();
});

describe('controlled substances (owner 2026-12-05, API-06)', () => {
  it('keeps annual quotas, refuses orders and receipts over the remaining quota, and reports the position', async () => {
    // Quotas: QA Manager only, controlled items only, one per item and year.
    const body = { itemId: ids.cs, quotaYear: 2026, quotaQty: '100', authorityRef: 'ANF/QUOTA/2026/17' };
    expectError(await call('buyer', 'post', '/master/controlled-quotas', body), 403, 'FORBIDDEN');
    expectError(await call('qa', 'post', '/master/controlled-quotas', { ...body, itemId: ids.plain }), 400, 'VALIDATION_FAILED');
    expectError(await call('qa', 'post', '/master/controlled-quotas', { ...body, quotaQty: '0' }), 400, 'VALIDATION_FAILED');
    const quota = await call('qa', 'post', '/master/controlled-quotas', body);
    expect(quota.status, JSON.stringify(quota.body)).toBe(201);
    expect(quota.body).toMatchObject({ itemCode: 'CS-1', quotaYear: 2026, quotaQty: '100.0000', authorityRef: 'ANF/QUOTA/2026/17' });
    expectError(await call('qa', 'post', '/master/controlled-quotas', body), 409, 'ALREADY_EXISTS');
    const amended = await call('qa', 'patch', `/master/controlled-quotas/${quota.body.id}`, { quotaQty: '120', authorityRef: 'ANF/QUOTA/2026/17-A', notes: 'Enhanced quota' });
    expect(amended.body).toMatchObject({ quotaQty: '120.0000', authorityRef: 'ANF/QUOTA/2026/17-A' });
    expect((await call('buyer', 'get', '/master/controlled-quotas?year=2026')).body).toHaveLength(1);
    expect((await call('buyer', 'get', '/master/controlled-items')).body.map((i: { code: string }) => i.code)).toEqual(['CS-1', 'CS-2']);

    // No quota for the year: refused at submit. A non-controlled API is not checked.
    const noQuota = await draftPo(ids.cs2!, '1');
    expectError(await submit(noQuota.id), 422, 'CONTROLLED_QUOTA_MISSING');
    const plain = await draftPo(ids.plain!, '50');
    expect((await submit(plain.id)).status).toBe(200);

    // 80 ordered; another 50 would pass 120 (refused); 40 fits exactly.
    const po1 = await draftPo(ids.cs!, '80');
    expect((await submit(po1.id)).status).toBe(200);
    expect((await approve(po1.id)).status).toBe(200);
    const po2 = await draftPo(ids.cs!, '50');
    const over = await submit(po2.id);
    expectError(over, 422, 'CONTROLLED_QUOTA_EXCEEDED');
    expect(over.body.error.details).toMatchObject({ quota: '120.0000', received: '0.0000', openOrders: '80.0000', requested: '50.0000', remaining: '40.0000' });
    // The database refuses it too.
    expect(await dbError(users.buyer!, `UPDATE purch.purchase_orders SET status = 'PENDING_APPROVAL' WHERE id = $1`, [po2.id])).toMatch(/^CONTROLLED_QUOTA_EXCEEDED/);
    const po3 = await draftPo(ids.cs!, '40');
    expect((await submit(po3.id)).status).toBe(200);
    // Approval re-checks: the QA Manager cuts the quota to 110 while PO 3 waits; its approval is refused.
    expect((await call('qa', 'patch', `/master/controlled-quotas/${quota.body.id}`, { quotaQty: '110', authorityRef: 'ANF/QUOTA/2026/17-B' })).status).toBe(200);
    expectError(await approve(po3.id), 422, 'CONTROLLED_QUOTA_EXCEEDED');
    expect((await call('qa', 'patch', `/master/controlled-quotas/${quota.body.id}`, { quotaQty: '120', authorityRef: 'ANF/QUOTA/2026/17-A' })).status).toBe(200);
    expect((await approve(po3.id)).status).toBe(200);

    let rows = await report();
    expect(rows.map((r) => [r.itemCode, r.quotaQty, r.received, r.openOrders, r.remaining, r.usedPct])).toEqual([
      ['CS-1', '120.0000', '0.0000', '120.0000', '0.0000', '100.00'],
      ['CS-2', null, '0.0000', '0.0000', null, null],
    ]);

    // Receipt of PO 1 (80) posts; the quota then drops to 100 and PO 3's 40 can no longer be received.
    const g1 = await grn(po1, 'CS-1', '80');
    expect((await act('store', `/purch/grns/${g1}/post`)).status).toBe(200);
    rows = await report('qa');
    expect(rows[0]).toMatchObject({ received: '80.0000', openOrders: '40.0000', remaining: '0.0000' });
    expect((await call('qa', 'patch', `/master/controlled-quotas/${quota.body.id}`, { quotaQty: '100', authorityRef: 'ANF/QUOTA/2026/17-C' })).status).toBe(200);
    const g3 = await grn(po3, 'CS-1', '40');
    const refused = await act('store', `/purch/grns/${g3}/post`);
    expectError(refused, 422, 'CONTROLLED_QUOTA_EXCEEDED');
    expect(refused.body.error.details).toMatchObject({ received: '80.0000', requested: '40.0000', remaining: '20.0000' });
    // The database function gives the same figures.
    const { rows: pos } = await client.query(`SELECT quota::text, received::text, open_po::text FROM purch.controlled_position(1, $1, 2026, NULL)`, [ids.cs]);
    expect(pos[0]).toEqual({ quota: '100.0000', received: '80.0000', open_po: '40.0000' });

    // Reads: purch.view, qa.view or inv.stock.view; not a Production Operator.
    expectError(await call('op', 'get', '/purch/controlled-quotas/report?year=2026'), 403, 'FORBIDDEN');
  });

  it('keeps the register of receipts, issues and balance per lot from the stock ledger', async () => {
    const { rows } = await client.query<{ id: string; lot_no: string }>(
      `SELECT l.id::text, l.lot_no FROM inv.lots l WHERE l.item_id = $1`, [ids.cs]);
    expect(rows).toHaveLength(1);
    const lot = rows[0]!;
    // A QC sample taken from the lot (an issue out of stock).
    const analyst = { userId: users.analyst!, companyId: '1', permissions: new Set(await withTransaction({ userId: '1', companyId: '1' }, (tx) => permissionKeysForUser(tx, users.analyst!))) };
    await withTransaction({ userId: users.analyst!, companyId: '1' }, (tx) =>
      postMovement(tx, analyst, { type: 'SAMPLE_ISSUE', lotId: lot.id, locationId: ids.loc!, qty: '12.5', date: '2026-11-20', refDocType: 'QC_SAMPLE', refDocId: '1', reasonCode: 'TEST' }));

    const reg = await call('store', 'get', `/inv/controlled-register?itemId=${ids.cs}&from=2026-01-01&to=2026-11-30`);
    expect(reg.status, JSON.stringify(reg.body)).toBe(200);
    expect(reg.body).toMatchObject({ opening: '0.0000', receipts: '80.0000', issues: '12.5000', closing: '67.5000' });
    expect(reg.body.lots).toHaveLength(1);
    expect(reg.body.lots[0]).toMatchObject({ lotNo: lot.lot_no, status: 'QUARANTINE', owner: 'COMPANY' });
    expect(reg.body.lots[0].entries.map((e: { date: string; movementType: string; qty: string; balance: string }) => [e.date, e.movementType, e.qty, e.balance])).toEqual([
      [GRN_DATE, 'RECEIPT', '80.0000', '80.0000'],
      ['2026-11-20', 'SAMPLE_ISSUE', '-12.5000', '67.5000'],
    ]);
    // From a later date: the receipt is in the opening balance.
    const later = await call('qa', 'get', `/inv/controlled-register?itemId=${ids.cs}&from=2026-11-10&to=2026-11-30`);
    expect(later.body).toMatchObject({ opening: '80.0000', receipts: '0.0000', issues: '12.5000', closing: '67.5000' });
    expect(later.body.lots[0].entries).toHaveLength(1);

    expectError(await call('store', 'get', `/inv/controlled-register?itemId=${ids.plain}&from=2026-01-01&to=2026-11-30`), 400, 'VALIDATION_FAILED');
    expectError(await call('store', 'get', `/inv/controlled-register?itemId=${ids.cs}&from=2026-11-30&to=2026-01-01`), 400, 'VALIDATION_FAILED');
    expectError(await call('op', 'get', `/inv/controlled-register?itemId=${ids.cs}&from=2026-01-01&to=2026-11-30`), 403, 'FORBIDDEN');
  });

  it('the database refuses quota changes by others and quotas on items that are not controlled', async () => {
    expect(await dbError(users.buyer!, `INSERT INTO master.controlled_quotas (item_id, quota_year, quota_qty, authority_ref) VALUES ($1, 2027, 5, 'X')`, [ids.cs])).toMatch(/^FORBIDDEN/);
    expect(await dbError(users.qa!, `INSERT INTO master.controlled_quotas (item_id, quota_year, quota_qty, authority_ref) VALUES ($1, 2027, 5, 'X')`, [ids.plain])).toMatch(/^VALIDATION_FAILED/);
    expect(await dbError(users.qa!, `UPDATE master.controlled_quotas SET quota_year = 2030 WHERE item_id = $1`, [ids.cs])).toMatch(/^RECORD_LOCKED/);
    expect(await dbError(users.qa!, `DELETE FROM master.controlled_quotas WHERE item_id = $1`, [ids.cs])).not.toBeNull();
  });
});
