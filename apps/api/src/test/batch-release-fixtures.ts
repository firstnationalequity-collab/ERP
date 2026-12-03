import { Decimal } from 'decimal.js';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { createApp } from '../app';
import { permissionKeysForUser } from '../core/auth/auth.repo';
import { addDays, companyToday } from '../core/dates';
import { systemContext, withTransaction } from '../db/client';
import { createLot, postMovement } from '../engines/inventory';
import { postStockJournal } from '../engines/posting';
import { createTestUser, TEST_PASSWORD } from './factories';
import { mappedCategorySql } from './inventory-accounts';

const roles = {
  planner: 'PLANNER', operator: 'PRODUCTION_OPERATOR', supervisor: 'PRODUCTION_SUPERVISOR', production: 'PRODUCTION_MANAGER',
  qa: 'QA_MANAGER', analyst: 'QC_ANALYST', qc: 'QC_MANAGER', store: 'STOREKEEPER', warehouse: 'WAREHOUSE_MANAGER', finance: 'FINANCE_MANAGER',
} as const;
type Who = keyof typeof roles;
const app = createApp();
const people = new Map<Who, { id: string; token: string }>();
let sequence = 0;

async function person(who: Who) {
  const existing = people.get(who);
  if (existing) return existing;
  const username = `qa_fixture_${who}`;
  const id = await createTestUser({ username, roleCodes: [roles[who]] });
  const res = await request(app).post('/api/v1/core/auth/login').send({ username, password: TEST_PASSWORD });
  if (res.status !== 200) throw new Error(`Fixture login failed for ${who}`);
  const row = { id, token: res.body.accessToken as string };
  people.set(who, row);
  return row;
}

async function call<T>(who: Who, method: 'get' | 'post' | 'put', url: string, payload?: object, idem?: string) {
  const req = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${(await person(who)).token}`);
  if (idem) req.set('Idempotency-Key', idem);
  if (payload) req.send(payload);
  const res = await req;
  if (res.status >= 400) throw new Error(`Fixture ${who} ${method} ${url} failed: ${res.status} ${JSON.stringify(res.body.error)}`);
  return res.body as T;
}

const sign = (meaning: string) => ({ signature: { password: TEST_PASSWORD, meaning, reason: 'Recorded fixture evidence checked' } });

export interface ReleaseFixture {
  orderId: string;
  lotId: string;
  lotNo: string;
}

export async function releaseFixtureBatch(orderId: string) {
  return call('qa', 'post', `/qa/batches/${orderId}/release`, sign('RELEASED'));
}

export async function closeFixtureBatch(orderId: string) {
  const path = `/prod/orders/${orderId}`;
  const close = await call<{ approvalId: string }>('supervisor', 'post', `${path}/close`);
  await call('production', 'post', `/core/approvals/${close.approvalId}/approve`, sign('APPROVED'));
  await call('supervisor', 'post', `${path}/bmr`, {});
}

export async function tryEarlyFixtureRelease(orderId: string) {
  return request(app).post(`/api/v1/qa/batches/${orderId}/release`)
    .set('Authorization', `Bearer ${(await person('qa')).token}`).send(sign('RELEASED'));
}

/** Real modern batch and QC data, with the requested quantity and value remaining after a 1% sample. */
export async function batchReleaseFixture(o: {
  locationId: string;
  quantity: string;
  value: string;
  customerId?: string;
  fgTaxCodeId?: string;
  albertMaterialCost?: string;
  shelfLifeMonths?: number;
  batchSequence?: number;
  afterMaterialIssue?: (orderId: string) => Promise<void>;
  receiveMaterials?: (source: { itemId: string; locationId: string; prefix: string }) => Promise<{ lotNo: string; qty: string }[]>;
  state?: 'IN_PROCESS' | 'AWAITING_QA' | 'RELEASED';
}): Promise<ReleaseFixture> {
  const serial = ++sequence;
  const today = companyToday();
  const state = o.state ?? 'RELEASED';
  const qty = new Decimal(o.quantity);
  const sampleQty = qty.div(100).toFixed(4);
  const outputQty = qty.plus(sampleQty).toFixed(4);
  const outputValue = new Decimal(o.value).mul('1.01').toFixed(2);
  const masters = await withTransaction(systemContext('QA release fixture masters'), async (tx) => {
    const one = async (query: ReturnType<typeof sql>) => (await tx.execute<{ id: string }>(query)).rows[0]!.id;
    const uom = await one(sql`INSERT INTO master.uoms (code,name) VALUES (${`QAU${serial}`},'QA fixture unit') RETURNING id`);
    const category = await one(sql.raw(mappedCategorySql(`QAC${serial}`, 'QA fixture category')));
    return { uom, category };
  });
  const warehouse = await person('warehouse');
  const qa = await person('qa');
  const actorTx = (userId: string) => ({ userId, companyId: '1', reason: 'QA release fixture' });
  const item = async (kind: 'RM' | 'FG') => {
    const code = `QA-${kind}-${serial}`;
    const id = await withTransaction(actorTx(warehouse.id), async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`
        INSERT INTO master.items (code,name,type,category_id,base_uom_id,status,qc_required,shelf_life_months,tax_code_id)
        VALUES (${code},${code},${kind},${masters.category},${masters.uom},'DRAFT',false,${kind === 'FG' ? o.shelfLifeMonths ?? 24 : null},${kind === 'FG' ? o.fgTaxCodeId ?? null : null}) RETURNING id`);
      await tx.execute(sql`INSERT INTO core.status_history (entity_table,entity_id,to_status,actor_id) VALUES ('master.items',${rows[0]!.id},'DRAFT',${warehouse.id})`);
      return rows[0]!.id;
    });
    await withTransaction(actorTx(qa.id), async (tx) => {
      await tx.execute(sql`INSERT INTO core.status_history (entity_table,entity_id,from_status,to_status,actor_id) VALUES ('master.items',${id},'DRAFT','ACTIVE',${qa.id})`);
      await tx.execute(sql`UPDATE master.items SET status = 'ACTIVE' WHERE id = ${id}`);
    });
    return id;
  };
  const supplier = o.customerId ? (o.albertMaterialCost === undefined ? 'CUSTOMER' : 'ALBERT') : null;
  const rawId = await item('RM');
  const fgId = await item('FG');
  const productId = await withTransaction(systemContext('QA release fixture product'), async (tx) => (
    await tx.execute<{ id: string }>(sql`INSERT INTO master.products (item_id,customer_id) VALUES (${fgId},${o.customerId ?? null}) RETURNING id`)
  ).rows[0]!.id);
  const store = await person('store');
  const rawLots = o.receiveMaterials
    ? await o.receiveMaterials({ itemId: rawId, locationId: o.locationId, prefix: `TRACE-RM-${serial}` })
    : [await withTransaction(actorTx(store.id), async (tx) => {
    const actor = { userId: store.id, companyId: '1', permissions: new Set(await permissionKeysForUser(tx, store.id)) };
    const lot = await createLot(tx, actor, {
      itemId: rawId, source: 'GRN', lotNo: `QA-RM-LOT-${serial}`, unitCost: o.albertMaterialCost ?? outputValue,
      expiryDate: addDays(today, 730), ownerCustomerId: supplier === 'CUSTOMER' ? o.customerId : undefined,
    });
    const receipt = await postMovement(tx, actor, {
      type: 'RECEIPT', lotId: lot.id, locationId: o.locationId, qty: '1', date: today, refDocType: 'GRN', refDocId: String(serial),
    });
    await postStockJournal(tx, actor, { movements: [receipt], narration: 'QA release fixture receipt' });
    return { lotNo: lot.lotNo, qty: '1' };
  })];
  const line = await call<{ id: string }>('production', 'post', '/master/production-lines', { code: `QAL${serial}`, name: 'QA fixture line' });
  await call('finance', 'post', '/fin/cost-rates', { productionLineId: line.id, effectiveFrom: today, machineRate: '0', labourRate: '0', overheadPct: '0' });
  const formula = await call<{ id: string }>('production', 'post', '/master/formulas', {
    productId, batchSize: outputQty, batchUomId: masters.uom, yieldMinPct: '98', yieldMaxPct: '101',
  });
  await call('production', 'put', `/master/formulas/${formula.id}/lines`, {
    lines: [{ itemId: rawId, qtyPerBatch: '1', uomId: masters.uom, ...(supplier ? { suppliedBy: supplier } : {}) }],
  });
  await call('production', 'put', `/master/formulas/${formula.id}/stages`, {
    stages: [{ name: 'Packing', lineClearanceRequired: false, ipcRequired: false }],
  });
  const approval = await call<{ approvalId: string }>('production', 'post', `/master/formulas/${formula.id}/submit`);
  await call('qa', 'post', `/core/approvals/${approval.approvalId}/approve`, sign('APPROVED'));
  const spec = await call<{ id: string }>('analyst', 'post', '/qc/specs', { itemId: fgId });
  await call('analyst', 'put', `/qc/specs/${spec.id}/tests`, { tests: [{ name: 'Identification', resultType: 'TEXT', textLimit: 'Conforms' }] });
  await call('analyst', 'post', `/qc/specs/${spec.id}/submit`);
  await call('qc', 'post', `/qc/specs/${spec.id}/approve`, sign('APPROVED'));
  if (o.batchSequence !== undefined) {
    await withTransaction(systemContext('Explicit QA fixture batch number'), (tx) => tx.execute(sql`
      INSERT INTO core.number_series_counters (series_id,period_key,next_value)
      SELECT s.id,${today.slice(0, 4)},${o.batchSequence} FROM core.number_series s WHERE s.doc_type = 'BATCH'
      ON CONFLICT (series_id,period_key) DO UPDATE SET next_value = EXCLUDED.next_value
      WHERE core.number_series_counters.next_value < EXCLUDED.next_value`));
  }
  const order = await call<{ id: string; batchNo: string }>('planner', 'post', '/prod/orders', { productId, plannedDate: today });
  const path = `/prod/orders/${order.id}`;
  await call('planner', 'post', `${path}/release`);
  for (const lot of rawLots) {
    const issue = await call<{ id: string }>('store', 'post', `${path}/issues`, { barcode: lot.lotNo, qty: lot.qty, ...sign('PERFORMED') });
    await call('operator', 'post', `${path}/issues/${issue.id}/verify`, sign('REVIEWED'));
  }
  await o.afterMaterialIssue?.(order.id);
  const stages = await call<{ stages: { id: string }[] }>('operator', 'get', `${path}/stages`);
  await call('operator', 'post', `${path}/stages/${stages.stages[0]!.id}/sign`, {
    productionLineId: line.id, machineHours: '0', labourHours: '0', ...sign('PERFORMED'),
  });
  const recorded = await call<{ outputs: { id: string }[] }>('operator', 'post', `${path}/outputs`, {
    qty: outputQty, locationId: o.locationId, ...sign('PERFORMED'),
  });
  const verified = await call<{ outputs: { lotId: string }[] }>('supervisor', 'post', `${path}/outputs/${recorded.outputs[0]!.id}/verify`, sign('REVIEWED'));
  const lotId = verified.outputs[0]!.lotId;
  const sampleId = await withTransaction(systemContext('QA release fixture sample'), async (tx) =>
    (await tx.execute<{ id: string }>(sql`SELECT id FROM qc.sample_requests WHERE lot_id = ${lotId}`)).rows[0]!.id);
  const sample = await call<{ tests: { id: string }[] }>('analyst', 'post', `/qc/samples/${sampleId}/take`, {
    locationId: o.locationId, testQty: sampleQty,
  }, `qa-fixture-sample-${serial}`);
  await call('analyst', 'post', `/qc/samples/${sampleId}/results`, { results: [{ specTestId: sample.tests[0]!.id, textValue: 'Conforms', complies: true }] });
  await call('qc', 'post', `/qc/samples/${sampleId}/review`, sign('REVIEWED'));
  if (state !== 'IN_PROCESS') await closeFixtureBatch(order.id);
  if (state === 'RELEASED') await releaseFixtureBatch(order.id);
  return { orderId: order.id, lotId, lotNo: order.batchNo };
}
