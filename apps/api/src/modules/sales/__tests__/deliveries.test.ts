import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pdfmake from 'pdfmake';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl, env } from '../../../config/env';
import { companyToday, setTestToday } from '../../../core/dates';
import { runSeed } from '../../../db/seed/run';
import { batchReleaseFixture, type ReleaseFixture } from '../../../test/batch-release-fixtures';
import { resetTestToday } from '../../../test/clock';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { dispatchTransport } from '../../../test/ar-delivery-fixtures';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const users: Record<string, string> = {};
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const today = companyToday();
let sequence = 0;
let own: ReleaseFixture;
let toll: ReleaseFixture;
let open: ReleaseFixture;
let awaitingQa: ReleaseFixture;

const api = (who: string, method: 'post' | 'get' | 'patch', path: string) =>
  request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${tokens[who]}`);
const post = (who: string, path: string, body: object = {}) => api(who, 'post', path).send(body);
const get = (who: string, path: string) => api(who, 'get', path);
const sign = (meaning = 'APPROVED', reason = 'Authorized test action') => ({ signature: { password: TEST_PASSWORD, reason, meaning } });
const delivery = (id: string) => `/sales/deliveries/${id}`;
const dispatch = (who: string, id: string, key: string) => post(who, `${delivery(id)}/dispatch`, { ...sign(), ...dispatchTransport }).set('Idempotency-Key', key);
const creditOrder = (customer = ids.city!, item = ids.ownItem!, qty = '20') => post('se', '/sales/orders', {
  customerId: customer, lines: [{ itemId: item, uomId: item === ids.tollItem ? ids.tollUom : item === ids.openItem ? ids.openUom : item === ids.qaItem ? ids.qaUom : ids.ownUom, qty }],
});
const error = (response: request.Response, status: number, code: string) => {
  expect({ status: response.status, body: response.body.error }).toMatchObject({ status, body: { code } });
};
const ok = (response: request.Response, status = 200) => {
  expect({ status: response.status, error: response.body.error }).toEqual({ status, error: undefined });
};

async function transaction<T>(actor: string, work: () => Promise<T>) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.user_id',$1,true), set_config('app.company_id','1',true)", [actor]);
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}
/** Inventory GL equals Σ own-stock ledger value after delivery dispatches and customer returns (rule 5). */
async function glEqualsLedger() {
  const gl = (await client.query<{ v: string }>(
    `SELECT COALESCE(sum(l.debit - l.credit), 0)::numeric(18,2)::text AS v FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE e.status IN ('POSTED', 'REVERSED') AND fin.is_inventory_account(e.company_id, l.account_id)`,
  )).rows[0]!.v;
  const ledger = (await client.query<{ v: string }>(
    `SELECT COALESCE(sum(m.value), 0)::numeric(18,2)::text AS v FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id WHERE l.owner_type = 'OWN'`,
  )).rows[0]!.v;
  expect(gl).toBe(ledger);
}
const one = async (sql: string, args: string[] = []) => (await client.query<{ id: string }>(sql, args)).rows[0]!.id;
async function salesOrder(args: { customer?: string; item?: string; qty?: string; confirm?: boolean } = {}) {
  const draft = await creditOrder(args.customer, args.item, args.qty);
  ok(draft, 201);
  if (args.confirm !== false) ok(await post('se', `/sales/orders/${draft.body.id}/confirm`));
  const stored = await get('se', `/sales/orders/${draft.body.id}`);
  ok(stored);
  return { id: String(draft.body.id), docNo: String(draft.body.docNo), lineId: String(stored.body.lines[0].id), status: String(stored.body.status) };
}
const create = (order: { id: string; lineId: string }, qty: string) =>
  post('sk', '/sales/deliveries', { orderId: order.id, lines: [{ orderLineId: order.lineId, qty }] });
async function makeDelivery(order: { id: string; lineId: string }, qty: string) {
  const res = await create(order, qty);
  ok(res, 201);
  return { id: String(res.body.id), docNo: String(res.body.docNo), lineId: String(res.body.lines[0].id) };
}
async function pickProposed(id: string, who = 'sk') {
  const plan = await get(who, `${delivery(id)}/pick-proposal`);
  ok(plan);
  return post(who, `${delivery(id)}/pick`, { picks: plan.body.proposed });
}
const customPick = (d: { id: string; lineId: string }, lotId: string, qty: string, reason?: string) => post('sk', `${delivery(d.id)}/pick`, {
  picks: [{ lineId: d.lineId, lotId, qty, locationId: ids.fgLoc }], reason,
});
const returnFrom = (deliveryId: string, pickId: string, qty: string, reason = 'Customer returned goods') =>
  post('wm', `${delivery(deliveryId)}/returns`, { pickId, locationId: ids.returnLoc, qty, reason }).set('Idempotency-Key', `return-m7b-${++sequence}`);

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, codes] of [
    ['se', ['SALES_EXECUTIVE']], ['sm', ['SALES_MANAGER']], ['sm2', ['SALES_MANAGER']], ['sk', ['STOREKEEPER']],
    ['wm', ['WAREHOUSE_MANAGER']], ['qa', ['QA_MANAGER']], ['both', ['WAREHOUSE_MANAGER', 'STOREKEEPER']], ['ceo', ['CEO']],
  ] as const) {
    users[name] = await createTestUser({ username: `do_${name}`, roleCodes: [...codes] });
    const response = await request(app).post('/api/v1/core/auth/login').send({ username: `do_${name}`, password: TEST_PASSWORD });
    ok(response);
    tokens[name] = response.body.accessToken;
  }
  await transaction('1', async () => {
    for (const [key, name, limit, tollCustomer] of [
      ['city', 'City Medical', '100000', 'false'], ['credit', 'Credit Medical', '0', 'false'],
      ['inactive', 'Inactive Medical', '100000', 'false'], ['toll', 'Contract Medical', '100000', 'true'],
    ] as const) {
      ids[key] = await one("INSERT INTO master.customers (code,name,ntn,status,credit_limit,is_toll_customer) VALUES ($1,$2,'1234567','ACTIVE',$3,$4) RETURNING id", [key.toUpperCase(), name, limit, tollCustomer]);
      await client.query("INSERT INTO core.status_history (entity_table,entity_id,to_status,actor_id) VALUES ('master.customers',$1,'ACTIVE',1)", [ids[key]]);
    }
    await client.query("INSERT INTO master.customer_addresses (customer_id,type,line1,city,is_default) VALUES ($1,'SHIPPING','17 Demo Street','Karachi',true)", [ids.city]);
    const wh = await one("INSERT INTO master.warehouses (code,name) VALUES ('M7B','Delivery warehouse') RETURNING id");
    ids.fgLoc = await one("INSERT INTO master.locations (warehouse_id,code,name) VALUES ($1,'READY','FG Ready') RETURNING id", [wh]);
    ids.returnLoc = await one("INSERT INTO master.locations (warehouse_id,code,name,is_returns_area) VALUES ($1,'RET','Returns',true) RETURNING id", [wh]);
  });
  own = await batchReleaseFixture({ locationId: ids.fgLoc!, quantity: '100', value: '1000', shelfLifeMonths: 2 });
  toll = await batchReleaseFixture({ locationId: ids.fgLoc!, quantity: '100', value: '0', customerId: ids.toll! });
  open = await batchReleaseFixture({ locationId: ids.fgLoc!, quantity: '50', value: '500', state: 'IN_PROCESS' });
  awaitingQa = await batchReleaseFixture({ locationId: ids.fgLoc!, quantity: '50', value: '500', state: 'AWAITING_QA' });
  const pl = await post('sm', '/master/price-lists', { code: 'DISP', name: 'Dispatch price list', currency: 'PKR', validFrom: today });
  ok(pl, 201);
  for (const [name, fixture] of [['own', own], ['toll', toll], ['open', open], ['qa', awaitingQa]] as const) {
    const row = (await client.query<{ item_id: string; base_uom_id: string; product_id: string }>(
      'SELECT l.item_id,i.base_uom_id,p.id AS product_id FROM inv.lots l JOIN master.items i ON i.id=l.item_id JOIN master.products p ON p.item_id=i.id WHERE l.id=$1', [fixture.lotId],
    )).rows[0]!;
    ids[`${name}Item`] = row.item_id;
    ids[`${name}Uom`] = row.base_uom_id;
    if (name === 'toll') {
      ok(await api('sm', 'patch', `/master/products/${row.product_id}`).send({
        qualityAgreementSignedOn: today,
        countersign: { username: 'do_qa', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Quality agreement checked' },
      }));
    }
    ok(await post('sm', `/master/price-lists/${pl.body.id}/lines`, { itemId: row.item_id, uomId: row.base_uom_id, unitPrice: '2' }), 201);
  }
  const sub = await post('sm', `/master/price-lists/${pl.body.id}/submit`);
  ok(sub);
  ok(await post('sm2', `/core/approvals/${sub.body.approvalId}/approve`, sign()));
}, 120_000);

afterAll(async () => { await client.end(); });

it('partially delivers, reserves and ships the remainder, balances stock against COGS, and protects the posted PDF', async () => {
  const order = await salesOrder();
  const first = await makeDelivery(order, '12');
  expect(first.docNo).toMatch(/^DO-2627-\d{5}$/);
  error(await create(order, '9'), 422, 'DELIVERY_EXCEEDS_OPEN');
  const picked = await pickProposed(first.id);
  ok(picked);
  expect(picked.body).toMatchObject({ status: 'PICKED', picks: [{ lotId: own.lotId, qty: '12.0000' }] });
  await expect(transaction(users.sk!, () => client.query(
    "INSERT INTO inv.stock_reservations (lot_id,ref_doc_type,ref_doc_id,qty) VALUES ($1,'PROD_ORDER',$2,1)", [own.lotId, first.id],
  ))).rejects.toThrow('LOT_NOT_APPROVED');
  expect((await client.query("SELECT qty FROM inv.stock_reservations WHERE ref_doc_type='DELIVERY_ORDER' AND ref_doc_id=$1", [first.id])).rows).toEqual([{ qty: '12.0000' }]);
  error(await post('wm', `${delivery(first.id)}/dispatch`, { ...sign(), ...dispatchTransport }), 400, 'VALIDATION_FAILED');
  error(await post('wm', `${delivery(first.id)}/dispatch`, sign()).set('Idempotency-Key', 'missing-transport'), 400, 'VALIDATION_FAILED');
  error(await post('wm', `${delivery(first.id)}/proof`), 409, 'INVALID_TRANSITION');
  error(await dispatch('sk', first.id, 'dispatch-forbidden-01'), 403, 'FORBIDDEN');
  const render = vi.spyOn(pdfmake, 'createPdf');
  try {
    const dispatched = await dispatch('wm', first.id, 'dispatch-m7b-first');
    ok(dispatched);
    expect(dispatched.body.status).toBe('DISPATCHED');
    expect(dispatched.body.dispatchEvidence).toMatchObject(dispatchTransport);
    const recorded = JSON.stringify(render.mock.calls.at(-1)?.[0]);
    for (const field of [first.docNo, order.docNo, 'City Medical', '17 Demo Street', own.lotNo, '30-11-2026', '31-12-2026', '12.0000', 'Dispatch approved by', 'Received by']) {
      expect(recorded).toContain(field);
    }
    const file = await get('se', `${delivery(first.id)}/note/pdf`);
    ok(file);
    expect(createHash('sha256').update(file.body).digest('hex')).toBe(dispatched.body.sha256);
    const proof = '/core/attachments/sales.dispatch_evidence/' + dispatched.body.dispatchEvidence.id;
    const attach = (who: string) => api(who, 'post', proof).set('x-file-name', 'signed-proof-test.pdf')
      .set('Content-Type', 'application/pdf').send(file.body as Buffer);
    error(await attach('se'), 403, 'FORBIDDEN');
    ok(await attach('wm'), 201);
    expect((await get('se', proof)).body).toEqual([expect.objectContaining({ fileName: 'signed-proof-test.pdf' })]);
    expect(createHash('sha256').update((await get('se', `${delivery(first.id)}/note/pdf`)).body).digest('hex')).toBe(dispatched.body.sha256);
    const stored = (await client.query<{ storage_key: string }>("SELECT storage_key FROM core.attachments WHERE record_table='sales.delivery_orders' AND record_id=$1", [first.id])).rows[0]!;
    const storedPath = resolve(env.STORAGE_DIR, stored.storage_key);
    const original = await readFile(storedPath);
    try {
      await writeFile(storedPath, '%PDF-1.4 changed');
      const corrupt = await get('se', `${delivery(first.id)}/note/pdf`);
      error(corrupt, 500, 'FILE_INTEGRITY_FAILED');
      expect(corrupt.headers['content-type']).toContain('application/json');
    } finally { await writeFile(storedPath, original); }
  } finally { render.mockRestore(); }
  const replay = await dispatch('wm', first.id, 'dispatch-m7b-first');
  ok(replay);
  expect(replay.headers['idempotent-replayed']).toBe('true');
  const partial = await get('se', `/sales/orders/${order.id}`);
  expect(partial.body).toMatchObject({ status: 'PARTIALLY_DELIVERED', lines: [{ dispatchedQty: '12.0000' }] });
  const second = await makeDelivery(order, '8');
  ok(await pickProposed(second.id));
  ok(await dispatch('wm', second.id, 'dispatch-m7b-second'));
  expect((await get('se', `/sales/orders/${order.id}`)).body).toMatchObject({ status: 'DELIVERED', lines: [{ dispatchedQty: '20.0000' }] });
  const ledger = (await client.query("SELECT -sum(value)::numeric(18,2) AS value FROM inv.stock_movements WHERE ref_doc_type='DELIVERY_ORDER' AND ref_doc_id IN ($1,$2) AND movement_type='DISPATCH'", [first.id, second.id])).rows[0].value;
  const cogs = (await client.query("SELECT sum(l.debit)::numeric(18,2) AS value FROM fin.journal_entries e JOIN fin.journal_lines l ON l.entry_id=e.id WHERE e.event='DISPATCH' AND e.source_type='DELIVERY_ORDER' AND e.source_id IN ($1,$2)", [first.id, second.id])).rows[0].value;
  expect(cogs).toBe(ledger);
  expect(cogs).toBe('200.00');
  expect((await client.query("SELECT qty FROM inv.stock_reservations WHERE ref_doc_type='DELIVERY_ORDER' AND ref_doc_id IN ($1,$2) ORDER BY ref_doc_id", [first.id, second.id])).rows).toEqual([{ qty: '0.0000' }, { qty: '0.0000' }]);

  const pickId = String(picked.body.picks[0].id);
  error(await returnFrom(first.id, pickId, '13'), 422, 'RETURN_EXCEEDS_DISPATCH');
  error(await returnFrom(first.id, pickId, '1', ' '), 400, 'VALIDATION_FAILED');
  const returned = await returnFrom(first.id, pickId, '2');
  ok(returned, 201);
  error(await returnFrom(first.id, pickId, '11'), 422, 'RETURN_EXCEEDS_DISPATCH');
  expect(returned.body).toMatchObject({ lotNo: `${own.lotNo}-R1`, lotStatus: 'HOLD' });
  await glEqualsLedger();
  expect((await get('qa', '/qa/return-lots')).body).toContainEqual(expect.objectContaining({ lotId: returned.body.lotId, lotStatus: 'HOLD' }));
});

it('refuses draft and credit-held orders and allows cancellation to free order quantities and stock', async () => {
  const draft = await salesOrder({ confirm: false });
  const held = await salesOrder({ customer: ids.credit });
  expect(held.status).toBe('ON_CREDIT_HOLD');
  error(await create(draft, '1'), 409, 'INVALID_TRANSITION');
  error(await create(held, '1'), 409, 'INVALID_TRANSITION');
  const order = await salesOrder();
  const d = await makeDelivery(order, '20');
  ok(await pickProposed(d.id));
  error(await create(order, '1'), 422, 'DELIVERY_EXCEEDS_OPEN');
  error(await post('se', `/sales/orders/${order.id}/cancel`, { reason: 'Cancel sales order' }), 409, 'INVALID_TRANSITION');
  ok(await post('sk', `${delivery(d.id)}/cancel`, { reason: 'Customer changed delivery date' }));
  expect((await client.query("SELECT qty FROM inv.stock_reservations WHERE ref_doc_type='DELIVERY_ORDER' AND ref_doc_id=$1", [d.id])).rows).toEqual([{ qty: '0.0000' }]);
  await makeDelivery(order, '20');
});

it('refuses an unclosed lot and a closed but unreleased lot through the API and database', async () => {
  for (const [kind, lotId, code] of [['open', open.lotId, 'BATCH_NOT_CLOSED'], ['qa', awaitingQa.lotId, 'LOT_NOT_RELEASED']] as const) {
    const order = await salesOrder({ item: ids[`${kind}Item`] });
    const d = await makeDelivery(order, '5');
    const plan = await get('sk', `${delivery(d.id)}/pick-proposal`);
    expect(plan.body.proposed).toEqual([]);
    error(await customPick(d, lotId, '5'), 422, code);
    await expect(transaction(users.sk!, () => client.query(
      'INSERT INTO sales.delivery_picks (line_id,lot_id,location_id,qty) VALUES ($1,$2,$3,5)', [d.lineId, lotId, ids.fgLoc],
    ))).rejects.toThrow(code);
  }
});

it('refuses expired stock at pick and rechecks eligibility at dispatch', async () => {
  const order = await salesOrder();
  const first = await makeDelivery(order, '2');
  ok(await pickProposed(first.id));
  const second = await makeDelivery(order, '2');
  setTestToday('2026-12-31');
  try {
    error(await customPick(second, own.lotId, '2'), 422, 'LOT_EXPIRED');
    error(await dispatch('wm', first.id, 'dispatch-m7b-expired'), 422, 'LOT_EXPIRED');
  } finally { resetTestToday(); }
});

it('refuses the wrong toll owner and ships toll stock with zero value and no dispatch journal', async () => {
  const order = await salesOrder({ customer: ids.toll, item: ids.tollItem });
  const d = await makeDelivery(order, '5');
  const wrong = await customPick(d, own.lotId, '5');
  error(wrong, 400, 'VALIDATION_FAILED');
  expect(wrong.body.error.message).toContain('wrong owner');
  const picked = await pickProposed(d.id);
  ok(picked);
  expect(picked.body.picks[0].lotId).toBe(toll.lotId);
  ok(await dispatch('wm', d.id, 'dispatch-m7b-toll'));
  expect((await client.query("SELECT value FROM inv.stock_movements WHERE ref_doc_type='DELIVERY_ORDER' AND ref_doc_id=$1", [d.id])).rows).toEqual([{ value: '0.00' }]);
  expect((await client.query("SELECT id FROM fin.journal_entries WHERE source_type='DELIVERY_ORDER' AND source_id=$1", [d.id])).rows).toEqual([]);
  await glEqualsLedger();
});

it('requires a reason to change FEFO and keeps the reason with the picked lot', async () => {
  const origin = await makeDelivery(await salesOrder(), '2');
  const pickedOrigin = await pickProposed(origin.id);
  ok(pickedOrigin);
  ok(await dispatch('wm', origin.id, 'dispatch-m7b-fefo-source'));
  const returned = await returnFrom(origin.id, pickedOrigin.body.picks[0].id, '1');
  ok(returned, 201);
  const returnLotId = String(returned.body.lotId);
  const returnLotNo = String(returned.body.lotNo);
  ok(await post('qa', `/qa/return-lots/${returnLotId}/release`, sign('RELEASED', 'Returned stock assessed as suitable')));
  const order = await salesOrder();
  const d = await makeDelivery(order, '1');
  const plan = await get('sk', `${delivery(d.id)}/pick-proposal`);
  ok(plan);
  expect(plan.body.proposed[0].lotId).toBe(own.lotId);
  const override = { picks: [{ lineId: d.lineId, lotId: returnLotId, locationId: ids.returnLoc, qty: '1' }] };
  error(await post('sk', `${delivery(d.id)}/pick`, override), 422, 'FEFO_VIOLATION');
  const picked = await post('sk', `${delivery(d.id)}/pick`, { ...override, reason: 'Use the assessed return for this replacement order' });
  ok(picked);
  expect(picked.body.picks[0]).toMatchObject({ lotNo: returnLotNo, overrideReason: 'Use the assessed return for this replacement order' });
});

it('refuses self-dispatch even when the picker has both roles', async () => {
  const d = await makeDelivery(await salesOrder(), '2');
  ok(await pickProposed(d.id, 'both'));
  error(await dispatch('both', d.id, 'dispatch-m7b-self'), 403, 'SEGREGATION_OF_DUTIES');
  ok(await dispatch('wm', d.id, 'dispatch-m7b-independent'));
});

it('refuses dispatch to a customer deactivated after picking without releasing the reservation', async () => {
  const d = await makeDelivery(await salesOrder({ customer: ids.inactive }), '2');
  ok(await pickProposed(d.id));
  await transaction('1', async () => {
    await client.query("INSERT INTO core.status_history (entity_table,entity_id,from_status,to_status,actor_id,reason) VALUES ('master.customers',$1,'ACTIVE','INACTIVE',1,'Test deactivation')", [ids.inactive]);
    await client.query("UPDATE master.customers SET status='INACTIVE' WHERE id=$1", [ids.inactive]);
  });
  error(await dispatch('wm', d.id, 'dispatch-m7b-inactive'), 422, 'CUSTOMER_NOT_ACTIVE');
  expect((await client.query("SELECT status FROM sales.delivery_orders WHERE id=$1", [d.id])).rows).toEqual([{ status: 'PICKED' }]);
});

it('serializes competing deliveries against the same open sales quantity', async () => {
  const order = await salesOrder({ qty: '5' });
  const competing = await Promise.all([create(order, '4'), create(order, '4')]);
  const outcomes = competing.sort((a, b) => a.status - b.status);
  ok(outcomes[0]!, 201);
  error(outcomes[1]!, 422, 'DELIVERY_EXCEEDS_OPEN');
  const remaining = await get('sk', `/sales/delivery-sources/${order.id}`);
  ok(remaining);
  expect(remaining.body).toMatchObject([{ openQty: '1.0000' }]);
});
