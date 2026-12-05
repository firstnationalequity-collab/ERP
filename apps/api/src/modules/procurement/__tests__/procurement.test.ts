import { orderAgainstRequisition } from '../../../test/purchase-order-fixtures';
// M3 task 2: exchange rates (owner Q4), purchase requisitions (owner Q6) and purchase orders with the approval
// matrix, the AVL block and PO segregation — the happy path and every refusal, through the real HTTP endpoints,
// plus the database guards of 0023.
import { createGrnThroughGate } from '../../../test/gate-pass-fixtures';
import pg from 'pg';
import { companyToday } from '../../../core/dates';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const ids: Record<string, string> = {};

const PO_DATE = '2026-11-20';

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const sign = (meaning: 'APPROVED' | 'REJECTED', reason = 'Checked the order') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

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
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [
    table, id, from, to, actor,
  ]);
const raw = (statement: string, params: unknown[] = [], userId = '1') => inTx(userId, () => client.query(statement, params));

async function vendor(code: string, opts: { foreign?: boolean; currency?: string; active?: boolean } = {}): Promise<string> {
  const id = await inTx(users.buyer!, async () => {
    const v = await one(
      `INSERT INTO master.vendors (code, name, ntn, is_foreign, country, currency, status)
       VALUES ($1, $1, $2, $3, $4, $5, 'DRAFT') RETURNING id`,
      [code, opts.foreign ? null : '1234567', opts.foreign ?? false, opts.foreign ? 'CN' : 'PK', opts.currency ?? 'PKR'],
    );
    await history('master.vendors', v, null, 'DRAFT', users.buyer!);
    return v;
  });
  if (opts.active !== false) {
    await inTx(users.pm!, async () => {
      await history('master.vendors', id, 'DRAFT', 'ACTIVE', users.pm!);
      await client.query(`UPDATE master.vendors SET status = 'ACTIVE' WHERE id = $1`, [id]);
    });
  }
  return id;
}

async function item(code: string, type: string, active = true): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, $2, $3, $4, 'DRAFT') RETURNING id`,
      [code, type, ids.category, ids.uom],
    );
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  if (active) {
    const activator = ['SPARE', 'CONSUMABLE'].includes(type) ? users.pm! : users.qa!; // non-GMP: master.item.manage
    await inTx(activator, async () => {
      await history('master.items', id, 'DRAFT', 'ACTIVE', activator);
      await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
    });
  }
  return id;
}

async function approvedSource(vendorId: string, itemId: string): Promise<string> {
  const id = await inTx(users.buyer!, async () => {
    const s = await one(
      `INSERT INTO master.approved_sources (vendor_id, item_id, manufacturer, manufacturing_site, status)
       VALUES ($1, $2, 'Maker Ltd', 'Site A', 'PENDING') RETURNING id`,
      [vendorId, itemId],
    );
    await history('master.approved_sources', s, null, 'PENDING', users.buyer!);
    return s;
  });
  await inTx(users.qa!, async () => {
    await history('master.approved_sources', id, 'PENDING', 'APPROVED', users.qa!);
    await client.query(`UPDATE master.approved_sources SET status = 'APPROVED' WHERE id = $1`, [id]);
  });
  return id;
}

async function approvalOf(poId: string) {
  const { rows } = await client.query<{ id: string; status: string; measured_amount: string | null }>(
    `SELECT id, status, measured_amount FROM core.approvals WHERE doc_table = 'purch.purchase_orders' AND doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [poId],
  );
  return rows[0]!;
}

const localPo = (vendorId: string, lines: { itemId: string; qty: string; unitPrice: string; prLineId?: string }[]) => ({
  poDate: PO_DATE,
  vendorId,
  poType: 'LOCAL',
  currency: 'PKR',
  lines,
});

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['buyer', ['PURCHASE_OFFICER']],
    ['buyer2', ['PURCHASE_OFFICER']],
    ['buyerpm', ['PURCHASE_OFFICER', 'PURCHASE_MANAGER']],
    ['pm', ['PURCHASE_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['production', ['PRODUCTION_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['ceo', ['CEO']],
  ] as const) {
    users[name] = await createTestUser({ username: `pr_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `pr_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(mappedCategorySql('RM', 'Raw material'));
  });
  ids.api = await item('API-1', 'API');
  ids.rm = await item('RM-1', 'RM');
  ids.spare = await item('SP-1', 'SPARE');
  ids.fg = await item('FG-1', 'FG');
  ids.draftItem = await item('RM-D', 'RM', false);
  ids.vendor = await vendor('V-LOCAL');
  ids.other = await vendor('V-OTHER');
  ids.foreign = await vendor('V-CHINA', { foreign: true, currency: 'USD' });
  ids.inactive = await vendor('V-DRAFT', { active: false });
  await approvedSource(ids.vendor, ids.api);
  await approvedSource(ids.vendor, ids.rm);
  ids.foreignSource = await approvedSource(ids.foreign, ids.api);
});

afterAll(async () => {
  await client.end();
});

// ------------------------------------------------------------------ exchange rates (owner Q4)

describe('daily exchange rates (fin.rate.manage, Finance Manager)', () => {
  it('lets the Finance Manager enter a rate, and Finance and Procurement read it', async () => {
    const res = await call('fm', 'post', '/fin/exchange-rates', { currency: 'usd', rateDate: PO_DATE, rate: '280.5000', source: 'SBP' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ currency: 'USD', rateDate: PO_DATE, rate: '280.500000', source: 'SBP' });
    expect((await call('buyer', 'get', '/fin/exchange-rates?currency=USD')).body).toHaveLength(1);
    expect((await call('ceo', 'get', '/fin/exchange-rates')).status).toBe(200);
  });

  it('refuses anyone else, PKR, a zero rate, and a correction without a reason', async () => {
    expect((await call('buyer', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: PO_DATE, rate: '1', source: 'SBP' })).status).toBe(403);
    expect((await call('fm', 'post', '/fin/exchange-rates', { currency: 'PKR', rateDate: PO_DATE, rate: '1', source: 'SBP' })).status).toBe(400);
    expect((await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: PO_DATE, rate: '0', source: 'SBP' })).status).toBe(400);
    // Rule 10 (owner 2026-11-25; 0028): NUMERIC(18,6), so 6 decimals are kept and a 7th is refused.
    expect((await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: PO_DATE, rate: '300.1234567', source: 'SBP' })).status).toBe(400);
    const noReason = await call('fm', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: PO_DATE, rate: '281', source: 'SBP' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.details).toMatchObject({ field: 'reason' });
  });

  it('corrects a rate with a reason, keeping the old value in the audit log; currency and date never change', async () => {
    const res = await call('fm', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: PO_DATE, rate: '280.2500', source: 'SBP', reason: 'Typo in the rate' });
    expect(res.body.rate).toBe('280.250000');
    const { rows } = await client.query(
      `SELECT old_data->>'rate' AS old, new_data->>'rate' AS new, reason FROM core.audit_log WHERE table_name = 'fin.exchange_rates' AND action = 'UPDATE'`,
    );
    expect(rows).toEqual([{ old: '280.500000', new: '280.250000', reason: 'Typo in the rate' }]);
    await expect(raw(`UPDATE fin.exchange_rates SET rate_date = '2026-11-21' WHERE currency = 'USD'`)).rejects.toThrow(/FORBIDDEN/);
    await expect(raw(`DELETE FROM fin.exchange_rates`)).rejects.toThrow();
  });
});

// ------------------------------------------------------------------ requisitions (owner Q6)

async function rfqFixture(creator = 'buyer') {
  const date = companyToday();
  const pr = await call('buyer', 'post', '/purch/prs', {
    prDate: date, department: 'Procurement', lines: [{ itemId: ids.spare!, qty: '10' }],
  });
  expect(pr.status).toBe(201);
  const prId = String(pr.body.id);
  const prLineId = String(pr.body.lines[0].id);
  await submitAndApproveRequisition(prId);
  const input = { prId, lines: [{ prLineId, qty: '5' }], vendorIds: [ids.vendor!, ids.other!, ids.foreign!] };
  const created = await call(creator, 'post', '/purch/rfqs', input);
  expect({ status: created.status, error: created.body.error }).toEqual({ status: 201, error: undefined });
  const id = String(created.body.id);
  const recorded = { quoteNo: 'Q1', quoteDate: date, deliveryDate: null, currency: 'PKR', prices: { [prLineId]: '20' } };
  const offer = (index: number, body = recorded) => call('buyer', 'post', `/purch/rfqs/${id}/offers/${created.body.offers[index].id}`, body);
  const award = () => call('buyer', 'post', `/purch/rfqs/${id}/award`, { offerId: created.body.offers[0].id, poDate: date });
  return { id, input, prLineId, prId, created, date, offer, award, recorded };
}

async function withRfqThreshold(work: () => Promise<void>) {
  await raw(`INSERT INTO core.settings(key,value) VALUES('purch.rfq.min_value','{"amount":"75"}')
    ON CONFLICT(company_id,key) DO UPDATE SET value=excluded.value`);
  try {
    await work();
  } finally {
    await raw("UPDATE core.settings SET value='null' WHERE key='purch.rfq.min_value'");
  }
}

async function submitAndApproveRequisition(id: string, approver = 'pm') {
  const submitted = await call('buyer', 'post', `/purch/prs/${id}/submit`);
  expect(submitted.body).toMatchObject({ status: 'PENDING_APPROVAL', approvalId: expect.any(String) });
  const approved = await call(approver, 'post', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'));
  expect(approved.status).toBe(200);
}

describe('purchase requisitions: department approval before conversion', () => {
  it('creates, edits and submits a requisition; it is locked after submit', async () => {
    const res = await call('buyer', 'post', '/purch/prs', {
      prDate: PO_DATE,
      department: 'Production',
      lines: [{ itemId: ids.api, qty: '10' }],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ docNo: 'PR-2627-00001', status: 'DRAFT', createdByName: expect.any(String) });
    ids.pr = res.body.id;

    const edited = await call('buyer', 'patch', `/purch/prs/${ids.pr}`, {
      prDate: PO_DATE,
      requiredBy: '2026-12-15',
      department: 'Production',
      lines: [{ itemId: ids.api, qty: '10.5' }, { itemId: ids.rm, qty: '200' }, { itemId: ids.spare, qty: '2' }],
    });
    expect(edited.status).toBe(200);
    expect(edited.body.lines.map((l: { itemCode: string; qty: string }) => [l.itemCode, l.qty])).toEqual([
      ['API-1', '10.5000'],
      ['RM-1', '200.0000'],
      ['SP-1', '2.0000'],
    ]);

    await submitAndApproveRequisition(ids.pr!, 'production');
    expect((await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body.status).toBe('SUBMITTED');
    const locked = await call('buyer', 'patch', `/purch/prs/${ids.pr}`, { department: 'Production', prDate: PO_DATE, lines: [{ itemId: ids.api, qty: '1' }] });
    expect(locked.status).toBe(409);
    expect(locked.body.error.code).toBe('RECORD_LOCKED');
    const again = await call('buyer', 'post', `/purch/prs/${ids.pr}/submit`);
    expect(again.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('refuses users without purch.pr.manage, FG / inactive items, future dates and empty requisitions', async () => {
    const base = { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '1' }] };
    expect((await call('store', 'post', '/purch/prs', base)).status).toBe(403);
    expect((await call('ceo', 'post', '/purch/prs', base)).status).toBe(403);
    expect((await call('buyer', 'post', '/purch/prs', { ...base, lines: [{ itemId: ids.fg, qty: '1' }] })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/prs', { ...base, lines: [{ itemId: ids.draftItem, qty: '1' }] })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/prs', { ...base, prDate: '2099-01-01' })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/prs', { ...base, lines: [] })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/prs', { ...base, lines: [{ itemId: ids.rm, qty: '0' }] })).status).toBe(400);
  });

  it('requires a valid department and refuses conversion, self-approval and off-department approval while pending', async () => {
    const lines = [{ itemId: ids.rm, qty: '1' }];
    expect((await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, lines })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Unknown', lines })).status).toBe(400);
    const pr = await call('buyerpm', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines });
    expect(pr.status).toBe(201);
    const url = `/purch/prs/${pr.body.id}`;
    await expect(inTx(users.buyer!, async () => {
      await history('purch.purchase_requisitions', pr.body.id, 'DRAFT', 'SUBMITTED', users.buyer!);
      await client.query("UPDATE purch.purchase_requisitions SET status = 'SUBMITTED' WHERE id = $1", [pr.body.id]);
    })).rejects.toThrow(/cannot bypass department approval/);
    const submitted = await call('buyer2', 'post', `${url}/submit`);
    expect(submitted.body.status).toBe('PENDING_APPROVAL');
    const approval = `/core/approvals/${submitted.body.approvalId}`;
    expect((await call('buyerpm', 'post', `${approval}/approve`, sign('APPROVED'))).body.error.code).toBe('SEGREGATION_OF_DUTIES');
    expect((await call('production', 'post', `${approval}/approve`, sign('APPROVED'))).status).toBe(403);
    expect((await call('buyer', 'post', `${url}/convert`, {
      poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR',
      lines: [{ prLineId: pr.body.lines[0].id, unitPrice: '1' }],
    })).status).toBe(409);
    expect((await call('pm', 'post', `${approval}/reject`, sign('REJECTED', 'Confirm the specification'))).status).toBe(200);
    expect((await call('buyer', 'get', url)).body.status).toBe('DRAFT');
    await submitAndApproveRequisition(pr.body.id);
  });

  it('cancels a requisition only with a reason', async () => {
    const pr = (await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '1' }] })).body;
    expect((await call('buyer', 'post', `/purch/prs/${pr.id}/cancel`, {})).status).toBe(400);
    expect((await call('buyer', 'post', `/purch/prs/${pr.id}/cancel`, { reason: 'Not needed' })).body.status).toBe('CANCELLED');
    expect((await call('buyer', 'post', `/purch/prs/${pr.id}/submit`)).status).toBe(409);
  });

  it('orders chosen lines on a DRAFT PO, converts when fully covered, and refuses over-ordering', async () => {
    const pr = (await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body;
    const [apiLine, rmLine, spareLine] = pr.lines as { id: string }[];
    const header = { poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR' };

    const first = await call('buyer', 'post', `/purch/prs/${ids.pr}/convert`, {
      ...header,
      lines: [{ prLineId: apiLine!.id, unitPrice: '1500' }, { prLineId: rmLine!.id, unitPrice: '25.50' }],
    });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ docNo: 'PO-2627-00001', status: 'DRAFT', totalAmount: '20850.00' });
    expect(first.body.lines[0]).toMatchObject({ prDocNo: 'PR-2627-00001', qty: '10.5000', lineAmount: '15750.00' });
    ids.poFromPr = first.body.id;
    expect((await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body.status).toBe('SUBMITTED');

    const twice = await call('buyer', 'post', `/purch/prs/${ids.pr}/convert`, { ...header, lines: [{ prLineId: apiLine!.id, unitPrice: '1' }] });
    expect(twice.status).toBe(409);
    const cancel = await call('buyer', 'post', `/purch/prs/${ids.pr}/cancel`, { reason: 'Changed mind' });
    expect(cancel.status).toBe(409);

    const rest = await call('buyer', 'post', `/purch/prs/${ids.pr}/convert`, { ...header, vendorId: ids.other, lines: [{ prLineId: spareLine!.id, unitPrice: '900' }] });
    expect(rest.status).toBe(201);
    const after = (await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body;
    expect(after.status).toBe('CONVERTED');
    expect(after.lines.map((l: { poDocNo: string }) => l.poDocNo)).toEqual(['PO-2627-00001', 'PO-2627-00001', 'PO-2627-00002']);
  });

  it('refuses converting a DRAFT requisition, a line of another requisition, and dropping a requisition line from the PO', async () => {
    const draft = (await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '1' }] })).body;
    const header = { poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR' };
    expect((await call('buyer', 'post', `/purch/prs/${draft.id}/convert`, { ...header, lines: [{ prLineId: draft.lines[0].id, unitPrice: '1' }] })).status).toBe(409);
    await submitAndApproveRequisition(draft.id);
    const pr = (await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body;
    expect((await call('buyer', 'post', `/purch/prs/${draft.id}/convert`, { ...header, lines: [{ prLineId: pr.lines[0].id, unitPrice: '1' }] })).status).toBe(400);
    expect((await call('pm', 'post', `/purch/prs/${draft.id}/convert`, { ...header, lines: [{ prLineId: draft.lines[0].id, unitPrice: '1' }] })).status).toBe(403);

    const po = (await call('buyer', 'get', `/purch/pos/${ids.poFromPr}`)).body;
    const dropped = await call('buyer', 'patch', `/purch/pos/${ids.poFromPr}`, {
      ...header,
      lines: [{ itemId: ids.api, qty: '10.5', unitPrice: '1500', prLineId: po.lines[0].prLineId }],
    });
    expect(dropped.status).toBe(400);
    expect((await call('pm', 'post', `/purch/prs/${ids.pr}/lines/${po.lines[0].prLineId}/authorize-excess`, {
      qty: '1.5', ...sign('APPROVED', 'Supplier pack size'),
    })).status).toBe(200);
    const kept = await call('buyer', 'patch', `/purch/pos/${ids.poFromPr}`, {
      ...header,
      lines: po.lines.map((l: { itemId: string; prLineId: string }) => ({ itemId: l.itemId, qty: '12', unitPrice: '100', prLineId: l.prLineId })),
    });
    expect(kept.status, JSON.stringify(kept.body.error)).toBe(200);
    expect(kept.body.totalAmount).toBe('2400.00');
    expect((await call('buyer', 'get', `/purch/prs/${ids.pr}`)).body.status).toBe('SUBMITTED');
    expect((await call('buyer', 'patch', `/purch/pos/${ids.poFromPr}`, {
      ...header, lines: po.lines.map((l: { itemId: string; prLineId: string; qty: string; unitPrice: string }) =>
        ({ itemId: l.itemId, prLineId: l.prLineId, qty: l.qty, unitPrice: l.unitPrice })),
    })).status).toBe(200);
    // Database: a converted requisition's line cannot leave every PO.
    await expect(raw(`DELETE FROM purch.po_lines WHERE po_id = $1`, [ids.poFromPr])).rejects.toThrow(/must stay on a purchase order/);
  });
});

// ------------------------------------------------------------------ purchase orders

describe('purchase orders: AVL block and header rules', () => {
  it('refuses a GMP material from a vendor that is not an approved source (Done-when: non-AVL vendor PO refused)', async () => {
    const res = await call('buyer', 'post', '/purch/pos', localPo(ids.other!, [{ itemId: ids.api!, qty: '5', unitPrice: '1000' }]));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AVL_NOT_APPROVED');
    expect(res.body.error.message).toContain('API-1 (API)');
  });

  it('lets a non-GMP item (SPARE) be bought from any active vendor', async () => {
    const res = await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.other!, [{ itemId: ids.spare!, qty: '1', unitPrice: '5000' }]));
    expect(res.status).toBe(201);
  });

  it('refuses an inactive vendor, a foreign vendor on a local PO, a local PO in USD, an import PO without incoterm, FG items and future dates', async () => {
    const line = [{ itemId: ids.spare!, qty: '1', unitPrice: '1' }];
    const inactive = await call('buyer', 'post', '/purch/pos', localPo(ids.inactive!, line));
    expect(inactive.body.error.code).toBe('VENDOR_NOT_ACTIVE');
    expect((await call('buyer', 'post', '/purch/pos', localPo(ids.foreign!, line))).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/pos', { ...localPo(ids.vendor!, line), currency: 'USD' })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/pos', { ...localPo(ids.foreign!, line), poType: 'IMPORT', currency: 'USD' })).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/pos', localPo(ids.vendor!, [{ itemId: ids.fg!, qty: '1', unitPrice: '1' }]))).status).toBe(400);
    expect((await call('buyer', 'post', '/purch/pos', { ...localPo(ids.vendor!, line), poDate: '2099-01-01' })).status).toBe(400);
    expect((await call('pm', 'post', '/purch/pos', localPo(ids.vendor!, line))).status).toBe(403);
  });
});

it('serializes split POs, refuses unauthorised excess in service and DB, and frees quantity on cancellation', async () => {
  const pr = await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '10' }] });
  expect(pr.status).toBe(201);
  await submitAndApproveRequisition(pr.body.id);
  const lineId: string = pr.body.lines[0].id;
  const order = (qty: string) => call('buyer', 'post', `/purch/prs/${pr.body.id}/convert`, {
    poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR',
    lines: [{ prLineId: lineId, qty, unitPrice: '1' }],
  });
  const first = await order('6');
  expect(first.status).toBe(201);
  expect((await order('5')).status).toBe(409);
  await expect(raw('UPDATE purch.po_lines SET qty=11,line_amount=11 WHERE id=$1', [first.body.lines[0].id], users.buyer))
    .rejects.toThrow(/exceeds requisition/);
  const split = await Promise.all([order('4'), order('4')]);
  expect(split.map((res) => res.status).sort()).toEqual([201, 409]);
  const second = split.find((res) => res.status === 201)!;
  const url = `/purch/prs/${pr.body.id}/lines/${lineId}/authorize-excess`;
  const excess = { qty: '2', ...sign('APPROVED', 'Supplier pack size changed') };
  expect((await call('fm', 'post', url, excess)).status).toBe(403);
  const badSign = await call('pm', 'post', url, { ...excess, signature: { ...excess.signature, password: 'wrong' } });
  expect([badSign.status, badSign.body.error.code]).toEqual([403, 'ESIGN_FAILED']);
  expect((await call('pm', 'post', url, excess)).body.lines[0].authorizedExcessQty).toBe('2.0000');
  expect((await order('2')).status).toBe(201);
  expect((await order('1')).status).toBe(409);
  expect((await call('buyer', 'post', `/purch/pos/${second.body.id}/cancel`, { reason: 'Vendor cannot deliver' })).status).toBe(200);
  expect((await order('4')).status).toBe(201);
});

it('permits standalone non-GMP POs only with the setting and a reason', async () => {
  const spare = localPo(ids.vendor!, [{ itemId: ids.spare!, qty: '1', unitPrice: '10' }]);
  const reason = 'Emergency replacement';
  expect((await call('buyer', 'post', '/purch/pos', { ...spare, noPrReason: reason })).status).toBe(400);
  await raw(`INSERT INTO core.settings (key,value) VALUES ('purch.po.allow_without_pr','true')
    ON CONFLICT (company_id,key) DO UPDATE SET value=EXCLUDED.value`);
  try {
    expect((await call('buyer', 'post', '/purch/pos', spare)).status).toBe(400);
    const ok = await call('buyer', 'post', '/purch/pos', { ...spare, noPrReason: reason });
    expect(ok.status).toBe(201);
    expect(ok.body.noPrReason).toBe(reason);
    const material = localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '1', unitPrice: '10' }]);
    expect((await call('buyer', 'post', '/purch/pos', { ...material, noPrReason: reason })).status).toBe(400);
  } finally {
    await raw(`UPDATE core.settings SET value='false' WHERE key='purch.po.allow_without_pr'`);
  }
});

describe('purchase orders: submit, approval matrix and segregation', () => {
  it('submits a local PO (rate 1), routes it to the Purchase Manager (≤ 500,000) and locks it', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.api!, qty: '100', unitPrice: '2500' }]))).body;
    ids.localPo = po.id;
    const sub = await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    expect(sub.status).toBe(200);
    expect(sub.body).toMatchObject({ status: 'PENDING_APPROVAL', exchangeRate: '1.000000', totalPkr: '250000.00', submittedBy: users.buyer });
    const approval = await approvalOf(po.id);
    expect(approval).toMatchObject({ status: 'PENDING', measured_amount: '250000.00' });
    expect(sub.body.approvalId).toBe(approval.id);

    const locked = await call('buyer', 'patch', `/purch/pos/${po.id}`, localPo(ids.vendor!, [{ itemId: ids.api!, qty: '1', unitPrice: '1' }]));
    expect(locked.body.error.code).toBe('RECORD_LOCKED');
    await expect(raw(`UPDATE purch.purchase_orders SET notes = 'x' WHERE id = $1`, [po.id])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(raw(`UPDATE purch.po_lines SET qty = 1, line_amount = 2500 WHERE po_id = $1`, [po.id])).rejects.toThrow(/RECORD_LOCKED/);

    expect((await call('fm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'))).status).toBe(403); // not the FM's band
    const ok = await call('pm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'));
    expect(ok.status).toBe(200);
    expect((await call('buyer', 'get', `/purch/pos/${po.id}`)).body.status).toBe('APPROVED');
    const { rows } = await client.query(
      `SELECT from_status, to_status, actor_id FROM core.status_history WHERE entity_table = 'purch.purchase_orders' AND entity_id = $1 ORDER BY id`,
      [po.id],
    );
    expect(rows).toEqual([
      { from_status: null, to_status: 'DRAFT', actor_id: users.buyer },
      { from_status: 'DRAFT', to_status: 'PENDING_APPROVAL', actor_id: users.buyer },
      { from_status: 'PENDING_APPROVAL', to_status: 'APPROVED', actor_id: users.pm },
    ]);
  });

  it('refuses the PO creator as approver, even when they also hold the approver role (rule 9)', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyerpm']!, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '10', unitPrice: '100' }]))).body;
    await call('buyer2', 'post', `/purch/pos/${po.id}/submit`); // submitted by someone else
    const approval = await approvalOf(po.id);
    const res = await call('buyerpm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'));
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'SEGREGATION_OF_DUTIES', details: { rule: 'PO creator ≠ PO approver' } });
    expect((await approvalOf(po.id)).status).toBe('PENDING');
    expect((await call('pm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'))).status).toBe(200);
  });

  it('needs Finance’s rate on the PO date for an import PO; above 5,000,000 PKR it goes to Purchase Manager then Finance Manager', async () => {
    const body = { poDate: '2026-11-19', vendorId: ids.foreign, poType: 'IMPORT', currency: 'USD', incoterm: 'CIF', lines: [{ itemId: ids.api, qty: '1000', unitPrice: '25.00' }] };
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, body)).body;
    expect(po.totalAmount).toBe('25000.00');
    const missing = await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatchObject({ code: 'RATE_MISSING', details: { currency: 'USD', date: '2026-11-19' } });

    await call('fm', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: '2026-11-19', rate: '280.123456', source: 'SBP' });
    const sub = await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    expect(sub.body).toMatchObject({ exchangeRate: '280.123456', totalPkr: '7003086.40' });
    const approval = await approvalOf(po.id);
    expect(approval.measured_amount).toBe('7003086.40');
    const { rows: steps } = await client.query(
      `SELECT s.step_no, r.code, s.status FROM core.approval_steps s JOIN core.roles r ON r.id = s.role_id WHERE s.approval_id = $1 ORDER BY s.step_no`,
      [approval.id],
    );
    expect(steps).toEqual([
      { step_no: 1, code: 'PURCHASE_MANAGER', status: 'PENDING' },
      { step_no: 2, code: 'FINANCE_MANAGER', status: 'WAITING' },
    ]);
    expect((await call('fm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'))).status).toBe(403);
    expect((await call('pm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/pos/${po.id}`)).body.status).toBe('PENDING_APPROVAL');
    expect((await call('fm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/pos/${po.id}`)).body.status).toBe('APPROVED');
  });

  it('a rejection returns the PO to DRAFT with the reason; it can be fixed and submitted again', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '10', unitPrice: '50' }]))).body;
    await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    const approval = await approvalOf(po.id);
    expect((await call('pm', 'post', `/core/approvals/${approval.id}/reject`, sign('REJECTED', 'Price too high'))).status).toBe(200);
    const back = (await call('buyer', 'get', `/purch/pos/${po.id}`)).body;
    expect(back.status).toBe('DRAFT');
    const { rows } = await client.query(
      `SELECT reason FROM core.status_history WHERE entity_table = 'purch.purchase_orders' AND entity_id = $1 AND to_status = 'DRAFT' AND from_status IS NOT NULL`,
      [po.id],
    );
    expect(rows).toEqual([{ reason: 'Price too high' }]);
    expect((await call('buyer', 'patch', `/purch/pos/${po.id}`, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '10', unitPrice: '45', prLineId: po.lines[0].prLineId }]))).status).toBe(200);
    expect((await call('buyer', 'post', `/purch/pos/${po.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
  });

  it('refuses the approval when the source was blocked while the PO waited (service and database)', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, { poDate: PO_DATE, vendorId: ids.foreign, poType: 'IMPORT', currency: 'USD', incoterm: 'FOB', lines: [{ itemId: ids.api, qty: '1', unitPrice: '10' }] })).body;
    expect((await call('buyer', 'post', `/purch/pos/${po.id}/submit`)).status).toBe(200);
    await inTx(users.qa!, async () => {
      await history('master.approved_sources', ids.foreignSource!, 'APPROVED', 'BLOCKED', users.qa!);
      await client.query(`UPDATE master.approved_sources SET status = 'BLOCKED' WHERE id = $1`, [ids.foreignSource]);
    });
    const approval = await approvalOf(po.id);
    const res = await call('pm', 'post', `/core/approvals/${approval.id}/approve`, sign('APPROVED'));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AVL_NOT_APPROVED');
    expect((await approvalOf(po.id)).status).toBe('PENDING');
    // The database refuses the same move on its own.
    await expect(
      inTx(users.pm!, async () => {
        await history('purch.purchase_orders', po.id, 'PENDING_APPROVAL', 'APPROVED', users.pm!);
        await client.query(`UPDATE purch.purchase_orders SET status = 'APPROVED' WHERE id = $1`, [po.id]);
      }),
    ).rejects.toThrow(/AVL_NOT_APPROVED/);
  });
});

describe('exchange rate lookup (owner 2026-11-25, answer 3)', () => {
  const eurPo = async (poDate: string) =>
    (await orderAgainstRequisition(app, tokens['buyer']!, { poDate, vendorId: ids.foreign, poType: 'IMPORT', currency: 'EUR', incoterm: 'FOB', lines: [{ itemId: ids.spare, qty: '1', unitPrice: '10' }] })).body;

  it('takes the latest rate on or before the PO date, up to fin.rate.max_age_days (3) old, and keeps its date', async () => {
    await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: '2026-11-13', rate: '300.0000', source: 'SBP' });
    await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: '2026-11-16', rate: '301.5000', source: 'SBP' });
    const friday = await eurPo('2026-11-19'); // 3 days after the 16th: allowed
    const sub = await call('buyer', 'post', `/purch/pos/${friday.id}/submit`);
    expect(sub.body).toMatchObject({ exchangeRate: '301.500000', exchangeRateDate: '2026-11-16' });
    const local = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '1', unitPrice: '10' }]))).body;
    expect((await call('buyer', 'post', `/purch/pos/${local.id}/submit`)).body).toMatchObject({ exchangeRate: '1.000000', exchangeRateDate: PO_DATE });
  });

  it('refuses a rate older than the limit (RATE_MISSING names the latest), and takes a newer one once entered', async () => {
    const late = await eurPo('2026-11-20'); // 4 days after the 16th
    const res = await call('buyer', 'post', `/purch/pos/${late.id}/submit`);
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'RATE_MISSING', details: { currency: 'EUR', maxAgeDays: 3, latestRateDate: '2026-11-16' } });
    await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: '2026-11-21', rate: '302.0000', source: 'SBP' }); // after the PO date: not used
    expect((await call('buyer', 'post', `/purch/pos/${late.id}/submit`)).status).toBe(422);
    await call('fm', 'post', '/fin/exchange-rates', { currency: 'EUR', rateDate: '2026-11-18', rate: '301.7500', source: 'SBP' });
    expect((await call('buyer', 'post', `/purch/pos/${late.id}/submit`)).body).toMatchObject({ exchangeRate: '301.750000', exchangeRateDate: '2026-11-18' });
  });
});

describe('purchase orders: cancel', () => {
  it('cancelling a PO frees its requisition lines (owner 2026-11-25, answer 4): requisition back to SUBMITTED, history kept, lines ordered again', async () => {
    const pr = (await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '5' }, { itemId: ids.spare, qty: '2' }] })).body;
    await submitAndApproveRequisition(pr.id);
    const header = { poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR' };
    const lines = (pr.lines as { id: string }[]).map((l) => ({ prLineId: l.id, unitPrice: '10' }));
    const po = (await call('buyer', 'post', `/purch/prs/${pr.id}/convert`, { ...header, lines })).body;
    expect((await call('buyer', 'get', `/purch/prs/${pr.id}`)).body.status).toBe('CONVERTED');

    const cancelled = (await call('buyer', 'post', `/purch/pos/${po.id}/cancel`, { reason: 'Vendor withdrew the offer' })).body;
    expect(cancelled.status).toBe('CANCELLED');
    expect(cancelled.lines.map((l: { prLineId: string | null; prDocNo: string; prReleased: boolean }) => [l.prLineId, l.prDocNo, l.prReleased])).toEqual([
      [null, pr.docNo, true],
      [null, pr.docNo, true],
    ]);
    const reopened = (await call('buyer', 'get', `/purch/prs/${pr.id}`)).body;
    expect(reopened.status).toBe('SUBMITTED');
    expect(reopened.lines.map((l: { poDocNo: string | null }) => l.poDocNo)).toEqual([null, null]);
    const { rows: hist } = await client.query(
      `SELECT from_status, to_status, reason FROM core.status_history WHERE entity_table = 'purch.purchase_requisitions' AND entity_id = $1 ORDER BY id`,
      [pr.id],
    );
    expect(hist.at(-1)).toEqual({ from_status: 'CONVERTED', to_status: 'SUBMITTED', reason: `Purchase order ${po.docNo} cancelled: its lines may be ordered again` });

    const again = await call('buyer', 'post', `/purch/prs/${pr.id}/convert`, { ...header, lines });
    expect(again.status).toBe(201);
    expect((await call('buyer', 'get', `/purch/prs/${pr.id}`)).body.status).toBe('CONVERTED');
  });

  it('database: a requisition link is freed only on a CANCELLED PO, and a requisition reopens only with a free line', async () => {
    const pr = (await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.spare, qty: '1' }] })).body;
    await submitAndApproveRequisition(pr.id);
    const po = (await call('buyer', 'post', `/purch/prs/${pr.id}/convert`, {
      poDate: PO_DATE, vendorId: ids.vendor, poType: 'LOCAL', currency: 'PKR', lines: [{ prLineId: pr.lines[0].id, unitPrice: '5' }],
    })).body;
    await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    await expect(raw(`UPDATE purch.po_lines SET released_pr_line_id = pr_line_id, pr_line_id = NULL WHERE po_id = $1`, [po.id])).rejects.toThrow(/RECORD_LOCKED/);
    await expect(
      inTx(users.buyer!, async () => {
        await history('purch.purchase_requisitions', pr.id, 'CONVERTED', 'SUBMITTED', users.buyer!);
        await client.query(`UPDATE purch.purchase_requisitions SET status = 'SUBMITTED' WHERE id = $1`, [pr.id]);
      }),
    ).rejects.toThrow(/stays CONVERTED/);
  });

  it('cancels a pending PO with its approval, and an approved PO, only with a reason', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '1', unitPrice: '10' }]))).body;
    await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    expect((await call('buyer', 'post', `/purch/pos/${po.id}/cancel`, {})).status).toBe(400);
    expect((await call('pm', 'post', `/purch/pos/${po.id}/cancel`, { reason: 'No longer needed' })).status).toBe(403);
    expect((await call('buyer', 'post', `/purch/pos/${po.id}/cancel`, { reason: 'No longer needed' })).body.status).toBe('CANCELLED');
    expect((await approvalOf(po.id)).status).toBe('CANCELLED');

    expect((await call('buyer', 'post', `/purch/pos/${ids.localPo}/cancel`, { reason: 'Supplier cannot deliver' })).body.status).toBe('CANCELLED');
    expect((await call('buyer', 'post', `/purch/pos/${ids.localPo}/cancel`, { reason: 'Again' })).status).toBe(409);
  });

  it('refuses cancelling a PO that has receipts (service and database)', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.spare!, qty: '10', unitPrice: '10' }]))).body;
    await call('buyer', 'post', `/purch/pos/${po.id}/submit`);
    await call('pm', 'post', `/core/approvals/${(await approvalOf(po.id)).id}/approve`, sign('APPROVED'));
    // A real receipt (task 3 GRN): period, location, then the Storekeeper posts 4 of 10.
    const loc = await inTx('1', async () => {
      const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('PRW', 'PO test store') RETURNING id`);
      return one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'Q1', 'Quarantine') RETURNING id`, [wh]);
    });
    const grn = await createGrnThroughGate(app, tokens['store']!, { poId: po.id, grnDate: PO_DATE, locationId: loc, lines: [{ poLineId: po.lines[0].id, qty: '4' }] });
    expect(grn.status).toBe(201);
    expect((await call('store', 'post', `/purch/grns/${grn.body.id}/post`).set('Idempotency-Key', 'pr-test-grn-1')).status).toBe(200);
    const res = await call('buyer', 'post', `/purch/pos/${po.id}/cancel`, { reason: 'Stop the rest' });
    expect(res.status).toBe(409);
    await expect(
      inTx(users.buyer!, async () => {
        await history('purch.purchase_orders', po.id, 'APPROVED', 'CANCELLED', users.buyer!);
        await client.query(`UPDATE purch.purchase_orders SET status = 'CANCELLED' WHERE id = $1`, [po.id]);
      }),
    ).rejects.toThrow(/has receipts/);
  });
});

describe('BULK / FG purchase setting (owner 2026-11-25, answer 6)', () => {
  const setAllow = (on: boolean) =>
    raw(`INSERT INTO core.settings (key, value) VALUES ('purch.allow_bulk_fg_purchase', $1::jsonb)
         ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(on)]);

  it('refuses FG on a PO while purch.allow_bulk_fg_purchase is off (default), allows it when on; the database agrees', async () => {
    const fgPo = () => call('buyer', 'post', '/purch/pos', localPo(ids.other!, [{ itemId: ids.fg!, qty: '1', unitPrice: '1' }]));
    const off = await fgPo();
    expect([off.status, off.body.error.message]).toEqual([400, expect.stringMatching(/purch.allow_bulk_fg_purchase is off/)]);
    const spare = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.other!, [{ itemId: ids.spare!, qty: '1', unitPrice: '1' }]))).body;
    await expect(raw(`UPDATE purch.po_lines SET item_id = $2 WHERE po_id = $1`, [spare.id, ids.fg])).rejects.toThrow(/made here, not bought/);
    await setAllow(true);
    try {
      const ordered = await orderAgainstRequisition(app, tokens.buyer!, localPo(ids.other!, [{ itemId: ids.fg!, qty: '1', unitPrice: '1' }]));
      expect(ordered.status).toBe(201);
      expect((await client.query('SELECT item_id FROM purch.po_lines WHERE po_id=$1', [ordered.body.id])).rows[0]?.item_id).toBe(ids.fg);
    } finally {
      await setAllow(false);
    }
  });
});

describe('purchase orders: database guards (0023)', () => {
  it('refuses a wrong line amount, a local PO in USD, an import PO without incoterm, and a DRAFT with receipts', async () => {
    const sevenDecimals = await call('buyer', 'post', '/purch/pos', localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '3', unitPrice: '0.0350001' }]));
    expect(sevenDecimals.status).toBe(400); // a unit price is a rate NUMERIC(18,6) (owner 2026-11-25)
    // A printed label at 0.035 PKR is ordered at its real price; the line amount rounds to 2 decimals, half-up.
    const labels = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [
      { itemId: ids.rm!, qty: '10000', unitPrice: '0.035' },
      { itemId: ids.rm!, qty: '3', unitPrice: '0.035' },
    ]))).body;
    expect(labels.lines.map((l: { unitPrice: string; lineAmount: string }) => [l.unitPrice, l.lineAmount])).toEqual([
      ['0.035000', '350.00'],
      ['0.035000', '0.11'], // 0.105 half-up
    ]);
    expect(labels.totalAmount).toBe('350.11');
    await expect(raw(`UPDATE purch.po_lines SET line_amount = 0.10 WHERE po_id = $1 AND line_no = 2`, [labels.id])).rejects.toThrow(/check/i);
    const ok = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.vendor!, [{ itemId: ids.rm!, qty: '3.3333', unitPrice: '0.35' }]))).body;
    expect(ok.lines[0].lineAmount).toBe('1.17'); // 1.166655 half-up
    await expect(raw(`UPDATE purch.po_lines SET line_amount = 1.16 WHERE po_id = $1`, [ok.id])).rejects.toThrow(/check/i);
    await expect(raw(`UPDATE purch.purchase_orders SET currency = 'USD' WHERE id = $1`, [ok.id])).rejects.toThrow(/check/i);
    await expect(raw(`UPDATE purch.purchase_orders SET po_type = 'IMPORT', currency = 'USD' WHERE id = $1`, [ok.id])).rejects.toThrow(/check/i);
    await expect(raw(`UPDATE purch.po_lines SET received_qty = 1 WHERE po_id = $1`, [ok.id])).rejects.toThrow(/no receipts/);
  });

  it('refuses a raw submit of a non-AVL line, a PO created straight as APPROVED, and deleting a PO', async () => {
    const po = (await orderAgainstRequisition(app, tokens['buyer']!, localPo(ids.other!, [{ itemId: ids.spare!, qty: '1', unitPrice: '1' }]))).body;
    const pr = await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.rm, qty: '1' }] });
    expect(pr.status).toBe(201);
    await submitAndApproveRequisition(pr.body.id);
    await raw(`INSERT INTO purch.po_lines (po_id, line_no, item_id, qty, unit_price, line_amount, pr_line_id)
      VALUES ($1, 2, $2, 1, 1, 1, $3)`, [po.id, ids.rm, pr.body.lines[0].id], users.buyer);
    await raw(`UPDATE purch.purchase_orders SET total_amount = 2 WHERE id = $1`, [po.id], users.buyer);
    await expect(
      inTx(users.buyer!, async () => {
        await history('purch.purchase_orders', po.id, 'DRAFT', 'PENDING_APPROVAL', users.buyer!);
        await client.query(
          `UPDATE purch.purchase_orders SET status = 'PENDING_APPROVAL', exchange_rate = 1, submitted_by = $2, submitted_at = now() WHERE id = $1`,
          [po.id, users.buyer],
        );
      }),
    ).rejects.toThrow(/AVL_NOT_APPROVED/);
    await expect(
      raw(`INSERT INTO purch.purchase_orders (doc_no, po_date, vendor_id, po_type, currency, status) VALUES ('X-1', $1, $2, 'LOCAL', 'PKR', 'APPROVED')`, [PO_DATE, ids.vendor]),
    ).rejects.toThrow(/starts as DRAFT/);
    await expect(raw(`DELETE FROM purch.purchase_orders WHERE id = $1`, [po.id])).rejects.toThrow();
  });
});

describe('RFQ comparative statement and waiver', () => {
  it('requires three distinct complete quotes above the threshold and creates the PO from the selected offer', () => withRfqThreshold(async () => {
    const rfq = await rfqFixture();
    expect((await call('store', 'post', '/purch/rfqs', rfq.input)).status).toBe(403);
    expect((await call('buyer', 'post', '/purch/rfqs', { ...rfq.input, vendorIds: [ids.vendor, ids.vendor] })).status).toBe(400);
    expect((await rfq.offer(0, { ...rfq.recorded, prices: {} })).status).toBe(400);
    expect((await rfq.offer(0)).status).toBe(200);
    expect((await rfq.offer(0)).status).toBe(409);
    expect((await rfq.offer(1, { ...rfq.recorded, quoteNo: 'Q2' })).status).toBe(200);
    expect((await rfq.award()).status).toBe(409);
    expect((await rfq.offer(2, { ...rfq.recorded, quoteNo: 'Q3' })).status).toBe(200);
    const po = await rfq.award();
    expect(po.status).toBe(201);
    expect(po.body).toMatchObject({ vendorId: ids.vendor, currency: 'PKR', totalAmount: '100.00',
      lines: [expect.objectContaining({ qty: '5.0000', unitPrice: '20.000000', prLineId: rfq.prLineId })] });
    expect((await rfq.award()).status).toBe(409);
    expect((await call('buyer', 'post', '/purch/pos/' + po.body.id + '/submit')).status).toBe(200);
  }));

  it('blocks direct submission above the threshold and requires a reason and independent Purchase Manager approval for a waiver', () => withRfqThreshold(async () => {
    const rfq = await rfqFixture();
    const order = await call('buyer', 'post', '/purch/prs/' + rfq.prId + '/convert', {
      vendorId: ids.vendor, poDate: rfq.date, poType: 'LOCAL', currency: 'PKR',
      lines: [{ prLineId: rfq.prLineId, qty: '5', unitPrice: '20' }],
    });
    expect(order.status).toBe(201);
    expect((await call('buyer', 'post', '/purch/pos/' + order.body.id + '/submit')).status).toBe(409);
    await expect(inTx(users.buyer!, async () => {
      await history('purch.purchase_orders', order.body.id, 'DRAFT', 'PENDING_APPROVAL', users.buyer!);
      await client.query("UPDATE purch.purchase_orders SET status='PENDING_APPROVAL', exchange_rate=1, exchange_rate_date=po_date, submitted_by=$2, submitted_at=now() WHERE id=$1", [order.body.id, users.buyer]);
    })).rejects.toThrow(/three vendor quotes/);
    expect((await call('buyer', 'post', '/purch/rfqs/' + rfq.id + '/request-waiver', { reason: '' })).status).toBe(400);
    expect((await rfq.offer(0)).status).toBe(200);
    expect((await call('buyer', 'post', '/purch/rfqs/' + rfq.id + '/request-waiver', { reason: 'Single qualified source available' })).status).toBe(200);
    const approval = await one("SELECT id FROM core.approvals WHERE doc_type='RFQ_WAIVER' AND doc_id=$1", [rfq.id]);
    expect((await call('buyer', 'post', '/core/approvals/' + approval + '/approve', sign('APPROVED'))).status).toBe(403);
    expect((await rfq.award()).status).toBe(409);
    expect((await call('pm', 'post', '/core/approvals/' + approval + '/approve', sign('APPROVED'))).status).toBe(200);
    const orderFromWaiver = await rfq.award();
    expect(orderFromWaiver.status).toBe(201);
    expect((await call('buyer', 'post', '/purch/pos/' + orderFromWaiver.body.id + '/submit')).status).toBe(200);
  }));

  it('refuses the RFQ creator as waiver approver even when someone else requested the waiver (service and database)', async () => {
    const rfq = await rfqFixture('buyerpm');
    expect((await call('buyer', 'post', `/purch/rfqs/${rfq.id}/request-waiver`, { reason: 'Single qualified source available' })).status).toBe(200);
    const approval = await one("SELECT id FROM core.approvals WHERE doc_type='RFQ_WAIVER' AND doc_id=$1", [rfq.id]);
    const self = await call('buyerpm', 'post', `/core/approvals/${approval}/approve`, sign('APPROVED'));
    expect([self.status, self.body.error.code]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    const step = await one("SELECT id FROM core.approval_steps WHERE approval_id=$1 AND status='PENDING'", [approval]);
    await expect(inTx(users.buyerpm!, async () => {
      const esign = await one(`INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
        VALUES ($1, 'pr_buyerpm', 'Buyer PM', 'APPROVED', 'Approving my own RFQ', 'core.approvals', $2) RETURNING id`, [users.buyerpm, approval]);
      await history('core.approval_steps', step, 'PENDING', 'APPROVED', users.buyerpm!);
      await client.query("UPDATE core.approval_steps SET status='APPROVED', acted_by=$2, acted_at=now(), esign_id=$3 WHERE id=$1", [step, users.buyerpm, esign]);
      await history('core.approvals', approval, 'PENDING', 'APPROVED', users.buyerpm!);
      await client.query("UPDATE core.approvals SET status='APPROVED', decided_at=now() WHERE id=$1", [approval]);
      await history('purch.rfqs', rfq.id, 'WAIVER_PENDING', 'WAIVED', users.buyerpm!);
      await client.query("UPDATE purch.rfqs SET status='WAIVED' WHERE id=$1", [rfq.id]);
    })).rejects.toThrow(/SEGREGATION_OF_DUTIES: the RFQ creator/);
    expect((await call('pm', 'post', `/core/approvals/${approval}/approve`, sign('APPROVED'))).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/rfqs/${rfq.id}`)).body.status).toBe('WAIVED');
  });
});

describe('requisition excess authorization: Purchase Manager e-signature, never the requisition creator', () => {
  it('refuses the creator in the service and the database, and an insert without its signature', async () => {
    const pr = await call('buyerpm', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Procurement', lines: [{ itemId: ids.spare, qty: '3' }] });
    expect(pr.status).toBe(201);
    const submitted = await call('buyerpm', 'post', `/purch/prs/${pr.body.id}/submit`);
    expect(submitted.body.status).toBe('PENDING_APPROVAL');
    expect((await call('pm', 'post', `/core/approvals/${submitted.body.approvalId}/approve`, sign('APPROVED'))).status).toBe(200);
    const lineId: string = pr.body.lines[0].id;
    const url = `/purch/prs/${pr.body.id}/lines/${lineId}/authorize-excess`;
    const own = await call('buyerpm', 'post', url, { qty: '1', ...sign('APPROVED', 'Pack size') });
    expect([own.status, own.body.error.code]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    await expect(inTx(users.buyerpm!, async () => {
      const esign = await one(`INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
        VALUES ($1, 'pr_buyerpm', 'Buyer PM', 'APPROVED', 'Pack size', 'purch.pr_lines', $2) RETURNING id`, [users.buyerpm, lineId]);
      await client.query(`INSERT INTO purch.pr_excess_authorizations (pr_line_id, qty, esign_id, reason) VALUES ($1, 1, $2, 'Pack size')`, [lineId, esign]);
    })).rejects.toThrow(/SEGREGATION_OF_DUTIES/);
    await expect(inTx(users.pm!, async () => {
      const esign = await one(`INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
        VALUES ($1, 'pr_buyer', 'Buyer', 'APPROVED', 'Pack size', 'purch.pr_lines', $2) RETURNING id`, [users.buyer, lineId]);
      await client.query(`INSERT INTO purch.pr_excess_authorizations (pr_line_id, qty, esign_id, reason) VALUES ($1, 1, $2, 'Pack size')`, [lineId, esign]);
    })).rejects.toThrow(/APPROVED signature for this requisition line is required/);
    const ok = await call('pm', 'post', url, { qty: '1', ...sign('APPROVED', 'Pack size') });
    expect([ok.status, ok.body.lines[0].authorizedExcessQty]).toEqual([200, '1.0000']);
  });
});
