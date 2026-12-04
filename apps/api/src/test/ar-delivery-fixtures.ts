import request from 'supertest';
import { sql } from 'drizzle-orm';
import { createApp } from '../app';
import { companyToday } from '../core/dates';
import { systemContext, withTransaction } from '../db/client';
import { batchReleaseFixture } from './batch-release-fixtures';
import { createTestUser, TEST_PASSWORD } from './factories';

type Role = 'acct' | 'se' | 'sm' | 'sm2' | 'sk' | 'wm' | 'ar' | 'fm' | 'qa' | 'arsm' | 'admin';
const roleSets: Record<Role, string[]> = {
  se: ['SALES_EXECUTIVE'], sm: ['SALES_MANAGER'], sm2: ['SALES_MANAGER'], sk: ['STOREKEEPER'],
  wm: ['WAREHOUSE_MANAGER'], ar: ['AR_OFFICER'], fm: ['FINANCE_MANAGER'], qa: ['QA_MANAGER'],
  arsm: ['AR_OFFICER', 'SALES_MANAGER'], admin: ['SYSTEM_ADMIN'], acct: ['ACCOUNTANT'],
};
const app = createApp();
const people = new Map<Role, { id: string; token: string }>();
let requestId = 0;
let sequence = 0;

export const arSign = (meaning = 'APPROVED') => ({ signature: { password: TEST_PASSWORD, reason: 'Reviewed for AR test', meaning } });
export const dispatchTransport = { vehicle: 'TEST-001', driver: 'Demo Driver', transporter: 'Demo Transport' };
export const arDispatchSign = () => ({ ...arSign(), ...dispatchTransport });
async function user(role: Role) {
  const existing = people.get(role);
  if (existing) return existing;
  const username = `ar_flow_${role}`;
  const id = await createTestUser({ username, roleCodes: roleSets[role] });
  const response = await request(app).post('/api/v1/core/auth/login').send({ username, password: TEST_PASSWORD });
  assertArOk(response);
  const created = { id, token: response.body.accessToken as string };
  people.set(role, created);
  return created;
}

export function assertArOk(response: request.Response, status = 200) {
  if (response.status !== status) throw new Error(`Expected ${status}; got ${response.status} ${JSON.stringify(response.body)}`);
}

export async function arGet(role: Role, path: string) {
  return request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${(await user(role)).token}`);
}

export async function arGetPdf(role: Role, path: string) {
  return request(app).get(`/api/v1${path}`).set('Authorization', `Bearer ${(await user(role)).token}`)
    .buffer(true).parse((stream, callback) => {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => callback(null, Buffer.concat(chunks)));
    });
}

export async function arPost(role: Role, path: string, body: object = {}, idempotent = false) {
  const req = request(app).post(`/api/v1${path}`).set('Authorization', `Bearer ${(await user(role)).token}`).send(body);
  if (idempotent) req.set('Idempotency-Key', `ar-flow-${++requestId}`);
  return req;
}

export async function arPatch(role: Role, path: string, body: object) {
  return request(app).patch(`/api/v1${path}`).set('Authorization', `Bearer ${(await user(role)).token}`).send(body);
}

export async function arCustomer(limit: string, toll = false) {
  const code = `ARTEST${++sequence}`;
  return withTransaction(systemContext('AR test customer master'), async (tx) => {
    const id = (await tx.execute<{ id: string }>(sql`
      INSERT INTO master.customers (code,name,ntn,payment_terms_days,credit_limit,is_toll_customer,status)
        VALUES (${code},${code},'1234567',30,${limit},${toll},'ACTIVE') RETURNING id
    `)).rows[0]!.id;
    await tx.execute(sql`INSERT INTO core.status_history(entity_table,entity_id,to_status,actor_id)
      VALUES ('master.customers',${id},'ACTIVE',1)`);
    return id;
  });
}

export async function arProductFixture(options: { price: string; taxRate: string; placeholder?: boolean; qty?: string; tollCustomerId?: string; albertMaterialCost?: string; priceCustomerId?: string;
  afterMaterialIssue?: (orderId: string) => Promise<void>;
  receiveMaterials?: Parameters<typeof batchReleaseFixture>[0]['receiveMaterials'];
}) {
  const serial = ++sequence;
  const loc = await withTransaction(systemContext('AR test warehouse master'), async (tx) => {
    const warehouse = (await tx.execute<{ id: string }>(sql`INSERT INTO master.warehouses(code,name)
      VALUES (${`ARWH${serial}`},'AR test warehouse') RETURNING id`)).rows[0]!.id;
    const ready = (await tx.execute<{ id: string }>(sql`INSERT INTO master.locations(warehouse_id,code,name)
      VALUES (${warehouse},'READY','FG ready') RETURNING id`)).rows[0]!.id;
    const returned = (await tx.execute<{ id: string }>(sql`INSERT INTO master.locations(warehouse_id,code,name,is_returns_area)
      VALUES (${warehouse},'RET','Returns',true) RETURNING id`)).rows[0]!.id;
    return { ready, returned };
  });
  const tax = await arPost('fm', '/master/tax-codes', {
    name: 'AR test sales tax', code: `ARST${serial}`, kind: 'SALES_TAX', rate: options.taxRate, isPlaceholder: options.placeholder ?? false,
  });
  assertArOk(tax, 201);
  const batch = await batchReleaseFixture({
    locationId: loc.ready, quantity: options.qty ?? '5000', value: options.tollCustomerId ? '0' : '1000',
    customerId: options.tollCustomerId, fgTaxCodeId: String(tax.body.id), albertMaterialCost: options.albertMaterialCost,
    afterMaterialIssue: options.afterMaterialIssue, receiveMaterials: options.receiveMaterials,
  });
  const data = await withTransaction(systemContext('Read AR test product'), async (tx) => (
    await tx.execute<{ itemId: string; uomId: string; productId: string }>(sql`
      SELECT l.item_id::text AS "itemId",i.base_uom_id::text AS "uomId", p.id::text AS "productId"
      FROM inv.lots l JOIN master.items i ON i.id=l.item_id JOIN master.products p ON p.item_id=i.id
      WHERE l.id=${batch.lotId}
    `)).rows[0]!);
  if (options.tollCustomerId) {
    await user('qa');
    assertArOk(await arPatch('sm', `/master/products/${data.productId}`, {
      qualityAgreementSignedOn: companyToday(),
      countersign: { username: 'ar_flow_qa', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Verified agreement' },
    }));
  }
  const list = await arPost('sm', '/master/price-lists', {
    code: `ARPL${serial}`, name: 'AR price list', currency: 'PKR', validFrom: companyToday(), customerId: options.priceCustomerId ?? options.tollCustomerId,
  });
  assertArOk(list, 201);
  const listId = String(list.body.id);
  assertArOk(await arPost('sm', `/master/price-lists/${listId}/lines`, { itemId: data.itemId, uomId: data.uomId, unitPrice: options.price }), 201);
  const sub = await arPost('sm', `/master/price-lists/${listId}/submit`);
  assertArOk(sub);
  assertArOk(await arPost('sm2', `/core/approvals/${sub.body.approvalId}/approve`, arSign()));
  return { ...data, ...batch, ...loc, taxId: String(tax.body.id) };
}

export type ArProductFixture = Awaited<ReturnType<typeof arProductFixture>>;

export async function arOrder(customerId: string, item: Pick<ArProductFixture, 'itemId' | 'uomId'>, qty: string, requestedDeliveryDate?: string) {
  const order = await arPost('se', '/sales/orders', { customerId, requestedDeliveryDate, lines: [{ itemId: item.itemId, uomId: item.uomId, qty }] });
  assertArOk(order, 201);
  return { id: String(order.body.id), lineId: String(order.body.lines[0].id) };
}

export async function arDelivery(customerId: string, fixture: ArProductFixture, qty: string, dispatch = true,
  options: { orderQty?: string; requestedDeliveryDate?: string } = {}) {
  const order = await arOrder(customerId, fixture, options.orderQty ?? qty, options.requestedDeliveryDate);
  const confirmed = await arPost('se', `/sales/orders/${order.id}/confirm`);
  assertArOk(confirmed);
  if (confirmed.body.status !== 'CONFIRMED') throw new Error('AR fixture order must confirm');
  const create = await arPost('sk', '/sales/deliveries', { orderId: order.id, lines: [{ orderLineId: String(confirmed.body.lines[0].id), qty }] });
  assertArOk(create, 201);
  const deliveryId = String(create.body.id);
  const lineId = String(create.body.lines[0].id);
  const pickId = dispatch ? await arDispatchDelivery(deliveryId) : '';
  return { orderId: order.id, lineId, deliveryId, pickId };
}

export async function arDispatchDelivery(deliveryId: string): Promise<string> {
  const plan = await arGet('sk', `/sales/deliveries/${deliveryId}/pick-proposal`);
  assertArOk(plan);
  const picked = await arPost('sk', `/sales/deliveries/${deliveryId}/pick`, { picks: plan.body.proposed });
  assertArOk(picked);
  assertArOk(await arPost('wm', `/sales/deliveries/${deliveryId}/dispatch`, arDispatchSign(), true));
  return String(picked.body.picks[0].id);
}

export async function postArFixtureInvoice(customerId: string, product: ArProductFixture, qty: string) {
  const delivery = await arDelivery(customerId, product, qty);
  const create = await arPost('ar', '/fin/sales-invoices', { customerId, date: companyToday(), deliveryLineIds: [delivery.lineId] });
  assertArOk(create, 201);
  const id = String(create.body.id);
  const posted = await arPost('ar', `/fin/sales-invoices/${id}/post`, {}, true);
  assertArOk(posted);
  return { ...delivery, id, posted };
}

export async function arPut(role: Role, path: string, body: object) {
  return request(app).put(`/api/v1${path}`).set('Authorization', `Bearer ${(await user(role)).token}`).send(body);
}
