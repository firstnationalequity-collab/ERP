// Stock adjustments (reason codes, value-based approval) and cycle counting (core enhancement 4, owner 2026-12-03; 0078).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { createLot, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { TEST_TODAY } from '../../../test/clock';
import { abcClasses } from '../cycle-counts.service';
import { Decimal } from 'decimal.js';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const ids: Record<string, string> = {};
const users: Record<string, string> = {};
const tokens: Record<string, string> = {};
let keyNo = 0;
let lotSeq = 0;

type Body = Record<string, unknown>;
const call = (who: string, method: 'get' | 'post' | 'put' | 'patch', url: string, body?: object) => {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).set('Idempotency-Key', `adjustments-${++keyNo}`);
  return body ? req.send(body) : req;
};
const sign = (meaning: 'APPROVED' | 'REJECTED', reason = 'Checked the stock') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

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
const history = (table: string, id: string, from: string | null, to: string, actor = '1') =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [table, id, from, to, actor]);

/** A GRN lot of `item` with `qty` received at `locationId` (qc_required false: APPROVED). */
async function stock(itemId: string, qty: string, unitCost: string, locationId = ids.loc1!, ownerCustomerId?: string): Promise<{ id: string; lotNo: string }> {
  const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users.store!));
  const actor = { userId: users.store!, companyId: '1', permissions: new Set(keys) };
  return withTransaction({ userId: users.store!, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, actor, { source: 'GRN', itemId, lotNo: `ADJ-${++lotSeq}`, unitCost, ...(ownerCustomerId ? { ownerCustomerId } : {}) });
    await postMovement(tx, actor, { type: 'RECEIPT', lotId: lot.id, locationId, qty, date: TEST_TODAY, refDocType: 'TEST', refDocId: lot.id });
    return { id: lot.id, lotNo: lot.lotNo };
  });
}
const balance = async (lotId: string, locationId = ids.loc1!) =>
  (await client.query<{ q: string }>(`SELECT coalesce(sum(qty), 0)::numeric(18,4)::text AS q FROM inv.stock_balances WHERE lot_id = $1 AND location_id = $2`, [lotId, locationId])).rows[0]!.q;
const approvalOf = async (docId: string) =>
  (await client.query<{ id: string }>(`SELECT id FROM core.approvals WHERE doc_table = 'inv.stock_adjustments' AND doc_id = $1 ORDER BY id DESC LIMIT 1`, [docId])).rows[0]!.id;
const stepsOf = async (docId: string) =>
  (
    await client.query<{ s: string }>(
      `SELECT s.step_no || ':' || r.code || ':' || s.status AS s FROM core.approval_steps s JOIN core.roles r ON r.id = s.role_id
        WHERE s.approval_id = $1 ORDER BY s.step_no, r.code`,
      [await approvalOf(docId)],
    )
  ).rows.map((r) => r.s);
const approve = async (who: string, docId: string) => call(who, 'post', `/core/approvals/${await approvalOf(docId)}/approve`, sign('APPROVED'));
const adjustment = (body: Body) => call('wm', 'post', '/inv/adjustments', { adjustmentDate: TEST_TODAY, ...body });

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['wm', ['WAREHOUSE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['fm', ['FINANCE_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['cfo', ['CFO']],
    ['acct', ['ACCOUNTANT']],
    ['storefm', ['STOREKEEPER', 'FINANCE_MANAGER']],
  ] as const) {
    users[name] = await createTestUser({ username: `adj_${name}`, roleCodes: [...roles] });
    tokens[name] = (await request(app).post('/api/v1/core/auth/login').send({ username: `adj_${name}`, password: TEST_PASSWORD })).body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(mappedCategorySql('RM', 'Raw material'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc1 = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'A1', 'Rack A1') RETURNING id`, [wh]);
    ids.loc2 = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'A2', 'Rack A2') RETURNING id`, [wh]);
    ids.toll = await one(`INSERT INTO master.customers (code, name, ntn, is_toll_customer, status) VALUES ('TOLL1', 'Toll', '1234567', true, 'ACTIVE') RETURNING id`);
    await history('master.customers', ids.toll!, null, 'ACTIVE');
  });
  for (const code of ['RM-CHEAP', 'RM-DEAR', 'RM-TOLL']) {
    await inTx(users.wm!, async () => {
      ids[code] = await one(
        `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, 'RM', $2, $3, 'DRAFT', false) RETURNING id`,
        [code, ids.category, ids.uom],
      );
      await history('master.items', ids[code]!, null, 'DRAFT', users.wm!);
    });
    await inTx(users.qa!, async () => {
      await history('master.items', ids[code]!, 'DRAFT', 'ACTIVE', users.qa!);
      await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [ids[code]]);
    });
  }
});

afterAll(async () => {
  await client.end();
});

describe('stock adjustments: reason codes, value-based approval, posting on the last approval', () => {
  it('Warehouse Manager drafts and submits; Finance Manager and QA Manager approve; the last one posts the movement and the journal', async () => {
    const lot = await stock(ids['RM-CHEAP']!, '10', '10.00');
    const draft = await adjustment({ reasonCode: 'DAMAGED', notes: 'Bag torn', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '2' }] });
    expect([draft.status, draft.body.status, draft.body.docNo]).toEqual([201, 'DRAFT', expect.stringMatching(/^SA-/)]);
    const sub = await call('wm', 'post', `/inv/adjustments/${draft.body.id}/submit`);
    expect(sub.body).toMatchObject({ status: 'PENDING_APPROVAL', valuePkr: null }); // no fin.costing.view / approve key
    expect(await stepsOf(draft.body.id)).toEqual(['1:FINANCE_MANAGER:PENDING', '1:QA_MANAGER:PENDING']);

    const own = await approve('wm', draft.body.id);
    expect([own.status, own.body.error.code]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    expect((await approve('acct', draft.body.id)).status).toBe(403);
    expect((await approve('fm', draft.body.id)).status).toBe(200);
    expect((await call('wm', 'get', `/inv/adjustments/${draft.body.id}`)).body.status).toBe('PENDING_APPROVAL');
    expect(await balance(lot.id)).toBe('10.0000');
    expect((await approve('qa', draft.body.id)).status).toBe(200);

    const done = await call('fm', 'get', `/inv/adjustments/${draft.body.id}`);
    expect(done.body).toMatchObject({ status: 'POSTED', valuePkr: '20.00', postedByName: 'Test adj_qa', journalDocNo: expect.stringMatching(/^SJ-/) });
    expect(done.body.lines[0]).toMatchObject({ direction: 'OUT', qty: '2.0000', value: '20.00', movementId: expect.any(String) });
    expect(await balance(lot.id)).toBe('8.0000');
    const m = await client.query(`SELECT movement_type, qty::text, reason_code, ref_doc_type FROM inv.stock_movements WHERE id = $1`, [done.body.lines[0].movementId]);
    expect(m.rows[0]).toEqual({ movement_type: 'ADJUSTMENT_OUT', qty: '-2.0000', reason_code: 'DAMAGED', ref_doc_type: 'STOCK_ADJUSTMENT' });
    const j = await client.query(
      `SELECT e.event, a.code, l.debit::text, l.credit::text FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id JOIN fin.accounts a ON a.id = l.account_id
        WHERE e.source_type = 'STOCK_ADJUSTMENT' AND e.source_id = $1 ORDER BY l.debit DESC`,
      [draft.body.id],
    );
    expect(j.rows.map((r) => [r.event, r.debit, r.credit])).toEqual([['STOCK_ADJUSTMENT', '20.00', '0.00'], ['STOCK_ADJUSTMENT', '0.00', '20.00']]);
    // Posted: never changes; a correction is a new adjustment.
    const edit = await call('wm', 'patch', `/inv/adjustments/${draft.body.id}`, { adjustmentDate: TEST_TODAY, reasonCode: 'OTHER', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '1' }] });
    expect([edit.status, edit.body.error.code]).toEqual([409, 'RECORD_LOCKED']);
  });

  it('above PKR 100,000 the CFO approves after the Finance and QA Managers; a found-stock gain credits Inventory gain', async () => {
    const lot = await stock(ids['RM-DEAR']!, '10', '1000.00');
    const draft = await adjustment({ reasonCode: 'FOUND_STOCK', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'IN', qty: '150' }] });
    await call('wm', 'post', `/inv/adjustments/${draft.body.id}/submit`);
    expect(await stepsOf(draft.body.id)).toEqual(['1:FINANCE_MANAGER:PENDING', '1:QA_MANAGER:PENDING', '2:CFO:WAITING']);
    const early = await approve('cfo', draft.body.id);
    expect(early.status).toBe(403);
    expect((await approve('fm', draft.body.id)).status).toBe(200);
    expect((await approve('qa', draft.body.id)).status).toBe(200);
    expect(await balance(lot.id)).toBe('10.0000');
    expect((await approve('cfo', draft.body.id)).status).toBe(200);
    expect(await balance(lot.id)).toBe('160.0000');
    expect((await call('cfo', 'get', `/inv/adjustments/${draft.body.id}`)).body).toMatchObject({ status: 'POSTED', valuePkr: '150000.00' });
  });

  it('refuses a reason in the wrong direction, COUNT_VARIANCE by hand, more than the stock, a future date, a lot twice and other roles', async () => {
    const lot = await stock(ids['RM-CHEAP']!, '5', '10.00');
    const line = (o: Body = {}) => [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '1', ...o }];
    const wrongWay = await adjustment({ reasonCode: 'SPILLAGE', lines: line({ direction: 'IN' }) });
    expect([wrongWay.status, wrongWay.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const found = await adjustment({ reasonCode: 'FOUND_STOCK', lines: line() });
    expect(found.body.error.code).toBe('VALIDATION_FAILED');
    expect((await adjustment({ reasonCode: 'COUNT_VARIANCE', lines: line() })).status).toBe(400);
    const tooMuch = await adjustment({ reasonCode: 'LOSS_THEFT', lines: line({ qty: '6' }) });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([422, 'INSUFFICIENT_STOCK']);
    const future = await adjustment({ adjustmentDate: '2027-01-01', reasonCode: 'OTHER', lines: line() });
    expect(future.body.error.code).toBe('VALIDATION_FAILED');
    const twice = await adjustment({ reasonCode: 'OTHER', lines: [...line(), ...line()] });
    expect(twice.body.error.code).toBe('VALIDATION_FAILED');
    expect((await call('store', 'post', '/inv/adjustments', { adjustmentDate: TEST_TODAY, reasonCode: 'OTHER', lines: line() })).status).toBe(403);
    expect((await call('fm', 'post', '/inv/adjustments', { adjustmentDate: TEST_TODAY, reasonCode: 'OTHER', lines: line() })).status).toBe(403);
  });

  it('a rejection returns it to DRAFT (edit and resubmit); a cancel withdraws the approval; customer-owned stock is adjusted at zero value', async () => {
    const lot = await stock(ids['RM-TOLL']!, '20', '0', ids.loc1, ids.toll);
    const draft = await adjustment({ reasonCode: 'DATA_CORRECTION', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '1' }] });
    await call('wm', 'post', `/inv/adjustments/${draft.body.id}/submit`);
    const rej = await call('qa', 'post', `/core/approvals/${await approvalOf(draft.body.id)}/reject`, sign('REJECTED', 'Recount first'));
    expect(rej.status).toBe(200);
    expect((await call('wm', 'get', `/inv/adjustments/${draft.body.id}`)).body.status).toBe('DRAFT');
    const edited = await call('wm', 'patch', `/inv/adjustments/${draft.body.id}`, { adjustmentDate: TEST_TODAY, reasonCode: 'DATA_CORRECTION', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '3' }] });
    expect(edited.body.lines[0].qty).toBe('3.0000');
    expect((await call('wm', 'post', `/inv/adjustments/${draft.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
    expect((await approve('fm', draft.body.id)).status).toBe(200);
    expect((await approve('qa', draft.body.id)).status).toBe(200);
    const posted = await call('fm', 'get', `/inv/adjustments/${draft.body.id}`);
    expect(posted.body).toMatchObject({ status: 'POSTED', valuePkr: '0.00', journalDocNo: null });
    expect(posted.body.lines[0]).toMatchObject({ customerOwned: true, value: '0.00' });
    expect(await balance(lot.id)).toBe('17.0000');

    const other = await adjustment({ reasonCode: 'OTHER', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'IN', qty: '1' }] });
    await call('wm', 'post', `/inv/adjustments/${other.body.id}/submit`);
    const cancelled = await call('wm', 'post', `/inv/adjustments/${other.body.id}/cancel`, { reason: 'Entered twice' });
    expect(cancelled.body.status).toBe('CANCELLED');
    const appr = await client.query(`SELECT status FROM core.approvals WHERE id = $1`, [await approvalOf(other.body.id)]);
    expect(appr.rows[0].status).toBe('CANCELLED');
  });

  it('DB: posting needs the approval and every line\'s movement; lines change only in DRAFT; COUNT_VARIANCE only with a count', async () => {
    const lot = await stock(ids['RM-CHEAP']!, '5', '10.00');
    const draft = await adjustment({ reasonCode: 'OTHER', lines: [{ lotId: lot.id, locationId: ids.loc1, direction: 'OUT', qty: '1' }] });
    await call('wm', 'post', `/inv/adjustments/${draft.body.id}/submit`);
    await expect(inTx(users.fm!, () => client.query(`UPDATE inv.stock_adjustments SET status = 'POSTED', posted_by = $2, posted_at = now() WHERE id = $1`, [draft.body.id, users.fm]))).rejects.toThrow(
      /approval matrix approved it/,
    );
    await expect(inTx(users.wm!, () => client.query(`UPDATE inv.stock_adjustment_lines SET qty = 2 WHERE adjustment_id = $1`, [draft.body.id]))).rejects.toThrow(/RECORD_LOCKED/);
    await expect(
      inTx(users.wm!, () => client.query(`UPDATE inv.stock_adjustments SET reason_code = 'COUNT_VARIANCE' WHERE id = $1`, [draft.body.id])),
    ).rejects.toThrow(/check constraint|RECORD_LOCKED/);
  });
});

describe('cycle counting: sheet by location / ABC class, blind count, variance → adjustment proposal → approval → posting', () => {
  it('classes items by own-stock value: A first 80 %, B up to 95 %, C the rest and zero value', () => {
    const v = (n: number) => new Decimal(n);
    const classes = abcClasses(new Map([['1', v(800)], ['2', v(150)], ['3', v(50)], ['4', v(0)]]), 80, 95);
    expect([...classes]).toEqual([['1', 'A'], ['2', 'B'], ['3', 'C'], ['4', 'C']]);
  });

  it('counts a location blind; the variance becomes a COUNT_VARIANCE adjustment the counter cannot approve; posting closes the count', async () => {
    const a = await stock(ids['RM-CHEAP']!, '30', '10.00', ids.loc2);
    const b = await stock(ids['RM-DEAR']!, '4', '1000.00', ids.loc2);
    const sheet = await call('wm', 'post', '/inv/cycle-counts', { locationId: ids.loc2 });
    expect([sheet.status, sheet.body.status, sheet.body.docNo]).toEqual([201, 'OPEN', expect.stringMatching(/^CC-/)]);
    expect(sheet.body.lines.map((l: Body) => [l.lotNo, l.sheetQty])).toEqual([[a.lotNo, '30.0000'], [b.lotNo, '4.0000']]);
    const blind = await call('storefm', 'get', `/inv/cycle-counts/${sheet.body.id}`);
    expect(blind.body.lines.map((l: Body) => l.sheetQty)).toEqual([null, null]);

    const [la, lb] = sheet.body.lines as { id: string }[];
    expect((await call('wm', 'put', `/inv/cycle-counts/${sheet.body.id}/counts`, { lines: [{ lineId: la!.id, countedQty: '1' }] })).status).toBe(403);
    expect((await call('storefm', 'put', `/inv/cycle-counts/${sheet.body.id}/counts`, { lines: [{ lineId: la!.id, countedQty: '28' }] })).status).toBe(200);
    const missing = await call('storefm', 'post', `/inv/cycle-counts/${sheet.body.id}/submit`);
    expect([missing.status, missing.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    await call('storefm', 'put', `/inv/cycle-counts/${sheet.body.id}/counts`, { lines: [{ lineId: lb!.id, countedQty: '4' }] });
    const counted = await call('storefm', 'post', `/inv/cycle-counts/${sheet.body.id}/submit`);
    expect(counted.body).toMatchObject({ status: 'COUNTED', countedByName: 'Test adj_storefm', varianceLines: 1 });
    expect(counted.body.lines.map((l: Body) => l.variance)).toEqual(['-2.0000', '0.0000']);
    expect((await call('storefm', 'put', `/inv/cycle-counts/${sheet.body.id}/counts`, { lines: [{ lineId: la!.id, countedQty: '30' }] })).status).toBe(409);

    expect((await call('storefm', 'post', `/inv/cycle-counts/${sheet.body.id}/propose`)).status).toBe(403);
    const proposed = await call('wm', 'post', `/inv/cycle-counts/${sheet.body.id}/propose`);
    expect(proposed.body).toMatchObject({ status: 'ADJUSTMENT_PROPOSED', adjustmentDocNo: expect.stringMatching(/^SA-/) });
    const adj = await call('fm', 'get', `/inv/adjustments/${proposed.body.adjustmentId}`);
    expect(adj.body).toMatchObject({ status: 'PENDING_APPROVAL', reasonCode: 'COUNT_VARIANCE', cycleCountDocNo: sheet.body.docNo, valuePkr: '20.00' });
    expect(adj.body.lines.map((l: Body) => [l.lotNo, l.direction, l.qty])).toEqual([[a.lotNo, 'OUT', '2.0000']]);
    // Waiting for approval: its lines no longer change; the counter (who also holds the Finance Manager role) approves no step.
    expect((await call('wm', 'patch', `/inv/adjustments/${adj.body.id}`, { adjustmentDate: TEST_TODAY, reasonCode: 'OTHER', lines: [{ lotId: a.id, locationId: ids.loc2, direction: 'OUT', qty: '1' }] })).body.error.code).toBe('INVALID_TRANSITION');
    const counter = await approve('storefm', adj.body.id);
    expect([counter.status, counter.body.error.code]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    expect((await approve('fm', adj.body.id)).status).toBe(200);
    expect((await approve('qa', adj.body.id)).status).toBe(200);
    expect(await balance(a.id, ids.loc2)).toBe('28.0000');
    expect((await call('wm', 'get', `/inv/cycle-counts/${sheet.body.id}`)).body.status).toBe('CLOSED');
  });

  it('no variance closes the count at submit; a class A sheet lists only class A items; a cancelled proposal returns the count to COUNTED', async () => {
    const sheetA = await call('wm', 'post', '/inv/cycle-counts', { abcClass: 'A' });
    expect(sheetA.status).toBe(201);
    expect(new Set(sheetA.body.lines.map((l: Body) => l.itemCode))).toEqual(new Set(['RM-DEAR']));
    expect(sheetA.body.lines.every((l: Body) => l.abcClass === 'A')).toBe(true);
    await call('storefm', 'put', `/inv/cycle-counts/${sheetA.body.id}/counts`, {
      lines: sheetA.body.lines.map((l: { id: string; sheetQty: string }) => ({ lineId: l.id, countedQty: l.sheetQty })),
    });
    expect((await call('storefm', 'post', `/inv/cycle-counts/${sheetA.body.id}/submit`)).body).toMatchObject({ status: 'CLOSED', varianceLines: 0 });

    const lot = await stock(ids['RM-CHEAP']!, '7', '10.00', ids.loc1);
    const sheet = await call('wm', 'post', '/inv/cycle-counts', { locationId: ids.loc1 });
    const mine = sheet.body.lines.find((l: Body) => l.lotId === lot.id);
    await call('storefm', 'put', `/inv/cycle-counts/${sheet.body.id}/counts`, {
      lines: sheet.body.lines.map((l: { id: string; sheetQty: string }) => ({ lineId: l.id, countedQty: l.id === mine.id ? '9' : l.sheetQty })),
    });
    await call('storefm', 'post', `/inv/cycle-counts/${sheet.body.id}/submit`);
    const proposed = await call('wm', 'post', `/inv/cycle-counts/${sheet.body.id}/propose`);
    expect(proposed.body.status).toBe('ADJUSTMENT_PROPOSED');
    expect((await call('wm', 'post', `/inv/adjustments/${proposed.body.adjustmentId}/cancel`, { reason: 'Recount the rack' })).body.status).toBe('CANCELLED');
    expect((await call('wm', 'get', `/inv/cycle-counts/${sheet.body.id}`)).body).toMatchObject({ status: 'COUNTED', adjustmentId: null });
    const cancelOpen = await call('wm', 'post', `/inv/cycle-counts/${sheet.body.id}/cancel`, { reason: 'Too late' });
    expect([cancelOpen.status, cancelOpen.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
  });
});
