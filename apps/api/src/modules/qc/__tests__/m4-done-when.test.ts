// M4 close-out (task 6): the build-plan Done-when, end to end.
//   1. A quarantined lot becomes issuable only after QC approval: refused for issue and reservation in QUARANTINE and
//      UNDER_TEST, refused while a test is missing, unreviewed or failed; issuable once the QC Manager approves it.
//   2. A rejected lot cannot move except by destroy / return: no issue, reservation or dispatch; in the database no
//      status move out of REJECTED but DESTROYED / RETURNED (0042 inv.lot_moves()), whoever asks; a witnessed DESTROY
//      empties it and closes it DESTROYED, after which it never moves again. The expired-lot path (owner 2026-11-30)
//      ends the same way: EXPIRED → REJECTED (QC) → witnessed disposal.
// The carried-over M3 test "GRN reversal refused once a sample is taken" is in procurement/__tests__/grn.test.ts.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LotStatus } from '@albert/shared';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { companyToday } from '../../../core/dates';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { verifyWitness } from '../../../core/esign/esign.service';
import type { Actor } from '../../../core/transition/transition';
import { closeDisposedLot, createLot, disposalSubject, postMovement, reserve } from '../../../engines/inventory';
import { postStockJournal } from '../../../engines/posting/posting.engine';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { runLotDateSweep } from '../../../jobs/lot-dates.job';
import { requestSample } from '../sample-requests.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;
let idem = 0;

const call = (who: string, method: 'get' | 'post' | 'put', url: string, body?: object) => {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).set('Idempotency-Key', `m4dw-${Date.now()}-${++idem}`);
  return body ? r.send(body) : r;
};
const sig = (meaning: string, reason = 'Results meet the specification') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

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
async function dbRefusal(userId: string, statements: (() => Promise<unknown>)[]): Promise<string> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [userId]);
    for (const s of statements) await s();
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');
    return 'OK';
  } catch (err) {
    return (err as Error).message.split(':')[0]!;
  } finally {
    await client.query('ROLLBACK');
  }
}
const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor: string, esignId: string | null = null) =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id, esign_id, reason) VALUES ($1, $2, $3, $4, $5, $6, 'Test')`, [
    table, id, from, to, actor, esignId,
  ]);
const statusOf = async (lotId: string) => (await client.query<{ status: string }>(`SELECT status FROM inv.lots WHERE id = $1`, [lotId])).rows[0]!.status;

/** Engine call rolled back: the refusal code, or 'OK'. */
async function attempt(who: string, work: (a: Actor) => (tx: Parameters<Parameters<typeof withTransaction>[1]>[0]) => Promise<unknown>): Promise<string> {
  try {
    await withTransaction({ userId: actors[who]!.userId, companyId: '1' }, async (tx) => {
      await work(actors[who]!)(tx);
      throw new Error('ROLLBACK');
    });
  } catch (err) {
    const e = err as { code?: string; message: string };
    return e.message === 'ROLLBACK' ? 'OK' : (e.code ?? e.message);
  }
  return 'NOT_REACHED';
}
const tryIssue = (lotId: string) =>
  attempt('store', (a) => (tx) => postMovement(tx, a, { type: 'ISSUE', lotId, locationId: ids.loc!, qty: '1', date: TODAY, refDocType: 'PROD_ORDER', refDocId: '1' }));
const tryReserve = (lotId: string) => attempt('store', (a) => (tx) => reserve(tx, a, { lotId, qty: '1', refDocType: 'PROD_ORDER', refDocId: '1' }));

async function item(code: string, type: string, qcRequired: boolean): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, $2, $3, $4, 'DRAFT', $5) RETURNING id`,
      [code, type, ids.category, ids.uom, qcRequired],
    );
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  await inTx(users.qa!, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', users.qa!);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** A GRN lot with 10 at loc and, for a QC item, its OPEN sample request. */
async function receivedLot(itemId: string, o: { expiryDate?: string } = {}): Promise<{ lotId: string; requestId: string | null }> {
  const a = actors.store!;
  return withTransaction({ userId: a.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, a, { source: 'GRN', itemId, lotNo: `DW-${++seq}`, unitCost: '10.00', expiryDate: o.expiryDate ?? '2099-12-31' });
    await postMovement(tx, a, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc!, qty: '10', date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
    const req = lot.status === 'QUARANTINE' ? await requestSample(tx, a, { lotId: lot.id, source: 'GRN', refDocId: String(seq) }) : null;
    return { lotId: lot.id, requestId: req?.id ?? null };
  });
}

/** Sample, enter the assay, review: the lot is UNDER_TEST with a reviewed result. */
async function tested(lot: { lotId: string; requestId: string | null }, assay: string): Promise<void> {
  const taken = await call('analyst', 'post', `/qc/samples/${lot.requestId}/take`, { locationId: ids.loc, testQty: '1' });
  expect([taken.status, taken.body.error]).toEqual([200, undefined]);
  expect([await tryIssue(lot.lotId), await tryReserve(lot.lotId)]).toEqual(['LOT_NOT_APPROVED', 'LOT_NOT_APPROVED']);
  // Not reviewed / no result yet: no approval.
  expect((await call('qcm', 'post', `/qc/lots/${lot.lotId}/approve`, sig('APPROVED'))).body.error.code).toBe('QC_RESULTS_INCOMPLETE');
  const testId = (taken.body.tests as { id: string }[])[0]!.id;
  const entered = await call('analyst', 'post', `/qc/samples/${lot.requestId}/results`, { results: [{ specTestId: testId, numericValue: assay }] });
  expect([entered.status, entered.body.error]).toEqual([200, undefined]);
  expect((await call('qcm', 'post', `/qc/lots/${lot.lotId}/approve`, sig('APPROVED'))).body.error.code).toBe('QC_RESULTS_NOT_REVIEWED');
  const reviewed = await call('qcm', 'post', `/qc/samples/${lot.requestId}/review`, sig('REVIEWED', 'Raw data checked'));
  expect([reviewed.status, reviewed.body.error]).toEqual([200, undefined]);
}

/** A witnessed DESTROY of `qty` (rule 1; 0020): the QA witness signs for this lot, type and quantity. */
async function destroy(lotId: string, qty: string) {
  const wm = actors.wm!;
  const witness = await verifyWitness(
    { userId: wm.userId, companyId: '1', sessionId: '0', username: 'm4dw_wm', mustChangePassword: false, passwordExpired: false, permissions: wm.permissions },
    { username: 'm4dw_qa', password: TEST_PASSWORD, meaning: 'WITNESSED', reason: 'Witnessed the destruction' },
    { ip: null, userAgent: 'vitest' },
    disposalSubject('DESTROY', lotId, qty),
  );
  await withTransaction({ userId: wm.userId, companyId: '1' }, async (tx) => {
    const m = await postMovement(tx, wm, { type: 'DESTROY', lotId, locationId: ids.loc!, qty, date: TODAY, refDocType: 'DISPOSAL', refDocId: String(++seq), witness });
    await postStockJournal(tx, wm, { movements: [m], narration: 'DESTROY (M4 done-when)' });
    await closeDisposedLot(tx, wm, m);
  });
}

/** Every status move out of `lotId`'s status other than `allowed`, tried in the DB by a holder of every lot key. */
async function otherMovesRefused(lotId: string, allowed: string[]): Promise<void> {
  const from = await statusOf(lotId);
  for (const to of LotStatus.filter((s) => s !== from && !allowed.includes(s))) {
    for (const who of ['qcm', 'qa', 'wm', 'ceo']) {
      const code = await dbRefusal(users[who]!, [async () => {
        const s = await one(`INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
                             SELECT id, username, full_name, 'APPROVED', 'Test', 'inv.lots', $2 FROM core.users WHERE id = $1 RETURNING id`, [users[who], lotId]);
        await history('inv.lots', lotId, from, to, users[who]!, s);
      }, () => client.query(`UPDATE inv.lots SET status = $1 WHERE id = $2`, [to, lotId])]);
      expect([from, to, who, code === 'OK']).toEqual([from, to, who, false]);
    }
  }
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['analyst', ['QC_ANALYST']],
    ['qcm', ['QC_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['ceo', ['CEO']],
  ] as const) {
    users[name] = await createTestUser({ username: `m4dw_${name}`, roleCodes: [...roles] });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users[name]!));
    actors[name] = { userId: users[name]!, companyId: '1', permissions: new Set(keys) };
    tokens[name] = (await request(app).post('/api/v1/core/auth/login').send({ username: `m4dw_${name}`, password: TEST_PASSWORD })).body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(`INSERT INTO master.item_categories (code, name) VALUES ('RM', 'Raw material') RETURNING id`);
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('QS', 'Quarantine store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'Q1', 'Bay Q1') RETURNING id`, [wh]);
  });
  const [y, m] = TODAY.split('-').map(Number) as [number, number];
  const fy = m >= 7 ? y : y - 1;
  await inTx(users.fm!, async () => {
    const p = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [`${fy}-${String((fy + 1) % 100).padStart(2, '0')}`, ((m + 5) % 12) + 1, `P-${TODAY.slice(0, 7)}`, `${TODAY.slice(0, 7)}-01`, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)],
    );
    await history('core.fiscal_periods', p, null, 'OPEN', users.fm!);
  });
  ids.api = await item('DW-API', 'API', true);
  ids.free = await item('DW-FREE', 'EXCIPIENT', false);
  const spec = await call('analyst', 'post', '/qc/specs', { itemId: ids.api });
  await call('analyst', 'put', `/qc/specs/${spec.body.id}/tests`, { tests: [{ name: 'Assay', resultType: 'NUMERIC', minValue: '98', maxValue: '102', unit: '%', isAssay: true }] });
  await call('analyst', 'post', `/qc/specs/${spec.body.id}/submit`);
  expect((await call('qcm', 'post', `/qc/specs/${spec.body.id}/approve`, sig('APPROVED', 'Checked against BP'))).status).toBe(200);
});

afterAll(async () => {
  await client.end();
});

describe('M4 Done when', () => {
  it('1. a quarantined lot becomes issuable only after QC approval', async () => {
    const lot = await receivedLot(ids.api!);
    expect(await statusOf(lot.lotId)).toBe('QUARANTINE');
    expect([await tryIssue(lot.lotId), await tryReserve(lot.lotId)]).toEqual(['LOT_NOT_APPROVED', 'LOT_NOT_APPROVED']);
    // Nobody but QC moves it on: QA, the Warehouse Manager and the CEO have no move out of QUARANTINE.
    for (const who of ['qa', 'wm', 'ceo']) {
      expect(await dbRefusal(users[who]!, [() => history('inv.lots', lot.lotId, 'QUARANTINE', 'APPROVED', users[who]!), () => client.query(`UPDATE inv.lots SET status = 'APPROVED' WHERE id = $1`, [lot.lotId])])).not.toBe('OK');
    }
    await tested(lot, '99.5');
    const approved = await call('qcm', 'post', `/qc/lots/${lot.lotId}/approve`, sig('APPROVED'));
    expect([approved.status, approved.body.error, approved.body.lotStatus]).toEqual([200, undefined, 'APPROVED']);
    expect([await tryIssue(lot.lotId), await tryReserve(lot.lotId)]).toEqual(['OK', 'OK']);

    // A failing lot never becomes issuable.
    const bad = await receivedLot(ids.api!);
    await tested(bad, '95');
    expect((await call('qcm', 'post', `/qc/lots/${bad.lotId}/approve`, sig('APPROVED'))).status).toBe(422);
    expect(await tryIssue(bad.lotId)).toBe('LOT_NOT_APPROVED');
  });

  it('2. a rejected lot cannot move except destroy / return; once destroyed it never moves again', async () => {
    const lot = await receivedLot(ids.api!);
    await tested(lot, '95');
    const rejected = await call('qcm', 'post', `/qc/lots/${lot.lotId}/reject`, sig('REJECTED', 'Assay below limit'));
    expect([rejected.status, rejected.body.error, rejected.body.lotStatus]).toEqual([200, undefined, 'REJECTED']);
    expect([await tryIssue(lot.lotId), await tryReserve(lot.lotId)]).toEqual(['LOT_NOT_APPROVED', 'LOT_NOT_APPROVED']);
    expect(
      await attempt('store', (a) => (tx) => postMovement(tx, a, { type: 'DISPATCH', lotId: lot.lotId, locationId: ids.loc!, qty: '1', date: TODAY, refDocType: 'DELIVERY', refDocId: '1', customerId: '1' })),
    ).not.toBe('OK');
    expect((await call('qcm', 'post', `/qc/lots/${lot.lotId}/approve`, sig('APPROVED'))).body.error.code).toBe('INVALID_TRANSITION');
    await otherMovesRefused(lot.lotId, ['DESTROYED', 'RETURNED']);
    // REJECTED → DESTROYED only with the disposal movement and its QA witness (0020), not by a status change alone.
    expect(await dbRefusal(users.wm!, [() => history('inv.lots', lot.lotId, 'REJECTED', 'DESTROYED', users.wm!), () => client.query(`UPDATE inv.lots SET status = 'DESTROYED' WHERE id = $1`, [lot.lotId])])).not.toBe('OK');

    await destroy(lot.lotId, '9'); // 10 received − 1 sampled
    expect(await statusOf(lot.lotId)).toBe('DESTROYED');
    await otherMovesRefused(lot.lotId, []);
  });

  it('expired lots (owner 2026-11-30) end the same way: EXPIRED → REJECTED by QC → witnessed destroy', async () => {
    const lot = await receivedLot(ids.free!, { expiryDate: '2026-01-31' });
    expect(await statusOf(lot.lotId)).toBe('APPROVED');
    await runLotDateSweep(TODAY);
    expect(await statusOf(lot.lotId)).toBe('EXPIRED');
    expect(await tryIssue(lot.lotId)).toBe('LOT_EXPIRED');
    await otherMovesRefused(lot.lotId, ['REJECTED']);
    const res = await call('qcm', 'post', `/qc/lots/${lot.lotId}/reject`, { ...sig('REJECTED', 'Past its expiry date'), category: 'EXPIRED' });
    expect([res.status, res.body.error, res.body.lotStatus]).toEqual([200, undefined, 'REJECTED']);
    await destroy(lot.lotId, '10');
    expect(await statusOf(lot.lotId)).toBe('DESTROYED');
  });
});
