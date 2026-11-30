// M4 task 5 (0041): the nightly job moves lots by date as the SYSTEM user. APPROVED → EXPIRED (expiry reached),
// APPROVED → RETEST_DUE (retest reached; opens a RETEST sample request when the lot has stock), RETEST_DUE → EXPIRED
// (cancels the OPEN RETEST request). Statuses only; running twice changes nothing. The database refuses these moves
// from anyone but SYSTEM and before the date, and RETEST requests not opened / cancelled by the job.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { databaseUrl } from '../../config/env';
import { systemContext, withTransaction } from '../../db/client';
import { runSeed } from '../../db/seed/run';
import { companyToday } from '../../core/dates';
import { permissionKeysForUser } from '../../core/auth/auth.repo';
import { transition, type Actor } from '../../core/transition/transition';
import { createLot, LotDateMoves, postMovement, statusByDate } from '../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../test/factories';
import { runLotDateSweep } from '../lot-dates.job';
import { runNightly } from '../nightly';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;
let idem = 0;

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const call = (who: string, method: 'get' | 'post' | 'put', url: string, body?: object) => {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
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
const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor: string) =>
  one(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id, reason) VALUES ($1, $2, $3, $4, $5, 'Test') RETURNING id`, [table, id, from, to, actor]);
const lotStatus = async (lotId: string) => (await client.query<{ status: string }>(`SELECT status FROM inv.lots WHERE id = $1`, [lotId])).rows[0]!.status;
const requestsOf = async (lotId: string) =>
  (await client.query<{ id: string; ref_doc_type: string; ref_doc_id: string; status: string }>(
    `SELECT id, ref_doc_type, ref_doc_id, status FROM qc.sample_requests WHERE lot_id = $1 ORDER BY id`, [lotId],
  )).rows;
/** The error code a statement raises (P0001 'CODE: message'), or 'OK'. Always rolled back. */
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

async function item(code: string, qcRequired: boolean): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, 'API', $2, $3, 'DRAFT', $4) RETURNING id`,
      [code, ids.category, ids.uom, qcRequired],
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

/** A GRN lot of the no-QC item (created APPROVED, answer 4) with `qty` at loc1. */
async function approvedLot(o: { expiryDate: string; retestDate?: string; qty?: string; itemId?: string }): Promise<string> {
  const a = actors.store!;
  return withTransaction({ userId: a.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, a, {
      source: 'GRN',
      itemId: o.itemId ?? ids.free!,
      lotNo: `J-${++seq}`,
      unitCost: '10.00',
      expiryDate: o.expiryDate,
      ...(o.retestDate ? { retestDate: o.retestDate } : {}),
    });
    if (o.qty !== '0') {
      await postMovement(tx, a, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc1!, qty: o.qty ?? '100', date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
    }
    return lot.id;
  });
}

async function tryIssue(lotId: string): Promise<string> {
  try {
    await withTransaction({ userId: actors.store!.userId, companyId: '1' }, async (tx) => {
      await postMovement(tx, actors.store!, { type: 'ISSUE', lotId, locationId: ids.loc1!, qty: '1', date: TODAY, refDocType: 'PROD_ORDER', refDocId: '1' });
      throw new Error('ROLLBACK');
    });
  } catch (err) {
    const e = err as { code?: string; message: string };
    return e.message === 'ROLLBACK' ? 'OK' : (e.code ?? e.message);
  }
  return 'NOT_REACHED';
}

function periodOf(date: string) {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const fyStart = m >= 7 ? y : y - 1;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const name = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return { fy: `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, no: ((m + 5) % 12) + 1, name: `${name}-${y}`, start: `${date.slice(0, 7)}-01`, end };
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
    ['admin', ['SYSTEM_ADMIN']],
  ] as const) {
    users[name] = await createTestUser({ username: `job_${name}`, roleCodes: [...roles] });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users[name]!));
    actors[name] = { userId: users[name]!, companyId: '1', permissions: new Set(keys) };
    tokens[name] = (await request(app).post('/api/v1/core/auth/login').send({ username: `job_${name}`, password: TEST_PASSWORD })).body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(`INSERT INTO master.item_categories (code, name) VALUES ('RM', 'Raw material') RETURNING id`);
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MS', 'Main store') RETURNING id`);
    ids.loc1 = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'A1', 'Bay A1') RETURNING id`, [wh]);
  });
  const p = periodOf(TODAY);
  await inTx(users.fm!, async () => {
    const id = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [p.fy, p.no, p.name, p.start, p.end],
    );
    await history('core.fiscal_periods', id, null, 'OPEN', users.fm!);
  });
  ids.free = await item('API-NOQC', false);
});

afterAll(async () => {
  await client.end();
});

describe('statusByDate', () => {
  it('expiry wins over retest; only APPROVED and RETEST_DUE lots move; "reached" includes today', () => {
    const d = (status: string, expiryDate: string | null, retestDate: string | null) => statusByDate({ status: status as 'APPROVED', expiryDate, retestDate }, '2026-12-01');
    expect(d('APPROVED', '2026-12-01', null)).toBe('EXPIRED');
    expect(d('APPROVED', '2026-12-01', '2026-11-01')).toBe('EXPIRED');
    expect(d('APPROVED', '2027-12-01', '2026-12-01')).toBe('RETEST_DUE');
    expect(d('APPROVED', '2026-12-02', '2026-12-02')).toBeNull();
    expect(d('APPROVED', null, null)).toBeNull();
    expect(d('RETEST_DUE', '2026-11-30', '2026-11-01')).toBe('EXPIRED');
    expect(d('RETEST_DUE', '2027-01-01', '2026-11-01')).toBeNull();
    for (const s of ['QUARANTINE', 'UNDER_TEST', 'HOLD', 'REJECTED', 'EXPIRED']) expect(d(s, '2026-01-01', '2026-01-01')).toBeNull();
    // 0042: a RELEASED FG / return lot expires too (its retest date plays no part).
    expect(d('RELEASED', '2026-12-01', '2026-01-01')).toBe('EXPIRED');
    expect(d('RELEASED', '2026-12-02', '2026-01-01')).toBeNull();
  });
});

describe('nightly job', () => {
  it('APPROVED → EXPIRED when the expiry date is reached, by SYSTEM, with a reason; the lot is no longer issuable', async () => {
    const lotId = await approvedLot({ expiryDate: TODAY });
    expect(await tryIssue(lotId)).toBe('LOT_EXPIRED');
    const run = await runLotDateSweep();
    expect(run.failed).toEqual([]);
    expect(run.changed.find((c) => c.lotId === lotId)).toMatchObject({ from: 'APPROVED', to: 'EXPIRED', sampleRequestId: null, cancelledRequests: 0 });
    expect(await lotStatus(lotId)).toBe('EXPIRED');
    const { rows } = await client.query(`SELECT actor_id, reason FROM core.status_history WHERE entity_table = 'inv.lots' AND entity_id = $1 AND to_status = 'EXPIRED'`, [lotId]);
    expect(rows).toEqual([{ actor_id: '1', reason: expect.stringMatching(/^Expiry date \d{2}-\d{2}-\d{4} reached \(nightly job\)$/) }]);
    expect(await tryIssue(lotId)).toBe('LOT_EXPIRED'); // still refused; the engine reports the date first
    expect(await requestsOf(lotId)).toEqual([]);
  });

  it('APPROVED → RETEST_DUE opens a RETEST sample request in the QC queue; QC re-samples and approves with the next retest date', async () => {
    const lotId = await approvedLot({ expiryDate: addDays(TODAY, 400), retestDate: addDays(TODAY, -1) });
    const run = await runLotDateSweep();
    const change = run.changed.find((c) => c.lotId === lotId);
    expect(change).toMatchObject({ from: 'APPROVED', to: 'RETEST_DUE', sampleRequestId: expect.any(String) });
    expect(await lotStatus(lotId)).toBe('RETEST_DUE');
    const [req] = await requestsOf(lotId);
    const { rows: moved } = await client.query<{ id: string; actor_id: string }>(
      `SELECT id, actor_id FROM core.status_history WHERE entity_table = 'inv.lots' AND entity_id = $1 AND to_status = 'RETEST_DUE'`, [lotId],
    );
    expect(req).toEqual({ id: change!.sampleRequestId, ref_doc_type: 'RETEST', ref_doc_id: moved[0]!.id, status: 'OPEN' });
    expect(moved[0]!.actor_id).toBe('1');
    expect(await tryIssue(lotId)).toBe('LOT_RETEST_DUE');

    const queue = await call('analyst', 'get', '/qc/samples?status=OPEN');
    expect(queue.body.items.find((x: { id: string }) => x.id === req!.id)).toMatchObject({ refDocType: 'RETEST', lotStatus: 'RETEST_DUE' });

    // Re-test: approved spec, sample (RETEST_DUE → UNDER_TEST), result, review, approval with the next retest date.
    const spec = await call('analyst', 'post', '/qc/specs', { itemId: ids.free });
    await call('analyst', 'put', `/qc/specs/${spec.body.id}/tests`, { tests: [{ name: 'Assay (HPLC)', resultType: 'NUMERIC', minValue: '98.0', maxValue: '102.0', unit: '%', isAssay: true }] });
    await call('analyst', 'post', `/qc/specs/${spec.body.id}/submit`);
    expect((await call('qcm', 'post', `/qc/specs/${spec.body.id}/approve`, sig('APPROVED', 'Checked against BP'))).status).toBe(200);
    const taken = await request(app).post(`/api/v1/qc/samples/${req!.id}/take`).set('Authorization', `Bearer ${tokens.analyst}`)
      .set('Idempotency-Key', `job-take-${++idem}`).send({ locationId: ids.loc1, testQty: '1' });
    expect([taken.status, taken.body.error]).toEqual([200, undefined]);
    expect(await lotStatus(lotId)).toBe('UNDER_TEST');
    const testId = (taken.body.tests as { id: string }[])[0]!.id;
    expect((await call('analyst', 'post', `/qc/samples/${req!.id}/results`, { results: [{ specTestId: testId, numericValue: '99.5' }] })).status).toBe(200);
    expect((await call('qcm', 'post', `/qc/samples/${req!.id}/review`, sig('REVIEWED', 'Raw data checked'))).status).toBe(200);
    const noDate = await call('qcm', 'post', `/qc/lots/${lotId}/approve`, sig('APPROVED'));
    expect(noDate.body.error.code).toBe('LOT_RETEST_DUE');
    const ok = await call('qcm', 'post', `/qc/lots/${lotId}/approve`, { ...sig('APPROVED'), retestDate: addDays(TODAY, 180) });
    expect([ok.status, ok.body.error]).toEqual([200, undefined]);
    expect(await lotStatus(lotId)).toBe('APPROVED');
    expect(await tryIssue(lotId)).toBe('OK');
    // The next run leaves it alone: the new retest date is not reached.
    expect((await runLotDateSweep()).changed.find((c) => c.lotId === lotId)).toBeUndefined();
  });

  it('RETEST_DUE → EXPIRED when the expiry is reached before sampling: the OPEN RETEST request is cancelled', async () => {
    const lotId = await approvedLot({ expiryDate: addDays(TODAY, 30), retestDate: addDays(TODAY, -5) });
    await runLotDateSweep();
    expect(await lotStatus(lotId)).toBe('RETEST_DUE');
    // Time passes: the expiry date is now reached. The test cannot move the clock, so it moves the date instead, with
    // 0042's expiry lock switched off inside this one transaction (nothing in the system changes an expiry date; the
    // lock itself is tested in modules/qa/__tests__/expired-lots.test.ts).
    await inTx('1', async () => {
      await client.query('ALTER TABLE inv.lots DISABLE TRIGGER guard_lot_expiry_fixed');
      await client.query(`UPDATE inv.lots SET expiry_date = $2 WHERE id = $1`, [lotId, addDays(TODAY, -1)]);
      await client.query('ALTER TABLE inv.lots ENABLE TRIGGER guard_lot_expiry_fixed');
    });
    const run = await runLotDateSweep();
    expect(run.changed.find((c) => c.lotId === lotId)).toMatchObject({ from: 'RETEST_DUE', to: 'EXPIRED', cancelledRequests: 1 });
    expect(await lotStatus(lotId)).toBe('EXPIRED');
    expect((await requestsOf(lotId)).map((r) => r.status)).toEqual(['CANCELLED']);
  });

  it('a lot past both dates goes straight to EXPIRED; an empty lot becomes RETEST_DUE without a sample request', async () => {
    const both = await approvedLot({ expiryDate: addDays(TODAY, -1), retestDate: addDays(TODAY, -10) });
    const empty = await approvedLot({ expiryDate: addDays(TODAY, 300), retestDate: TODAY, qty: '0' });
    const run = await runLotDateSweep();
    expect(run.changed.find((c) => c.lotId === both)).toMatchObject({ from: 'APPROVED', to: 'EXPIRED' });
    expect(run.changed.find((c) => c.lotId === empty)).toMatchObject({ from: 'APPROVED', to: 'RETEST_DUE', sampleRequestId: null });
    expect(await requestsOf(both)).toEqual([]);
    expect(await requestsOf(empty)).toEqual([]);
  });

  it('leaves lots whose dates are not reached, and lots QC or QA hold (QUARANTINE); a second run changes nothing', async () => {
    const future = await approvedLot({ expiryDate: addDays(TODAY, 1), retestDate: addDays(TODAY, 1) });
    const qcItem = await item('API-QC', true);
    const quarantined = await approvedLot({ itemId: qcItem, expiryDate: addDays(TODAY, -1) }); // qc_required → QUARANTINE
    expect(await lotStatus(quarantined)).toBe('QUARANTINE');
    const first = await runNightly();
    expect(first.lots.changed.map((c) => c.lotId)).not.toContain(future);
    expect(first.lots.changed.map((c) => c.lotId)).not.toContain(quarantined);
    expect([await lotStatus(future), await lotStatus(quarantined)]).toEqual(['APPROVED', 'QUARANTINE']);
    const again = await runNightly();
    expect([again.lots.changed, again.lots.failed]).toEqual([[], []]);
    expect(again.idempotencyKeysPurged).toBeGreaterThanOrEqual(0);
  });
});

describe('refusals', () => {
  it('core/transition: only the SYSTEM actor makes the date moves (not QC Manager, not admin)', async () => {
    const lotId = await approvedLot({ expiryDate: addDays(TODAY, -1) });
    for (const who of ['qcm', 'admin'] as const) {
      await expect(
        withTransaction({ userId: users[who]!, companyId: '1' }, (tx) => transition(tx, LotDateMoves, { entityId: lotId, to: 'EXPIRED', actor: actors[who]!, reason: 'Expired' })),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await lotStatus(lotId)).toBe('APPROVED');
  });

  it('database: the date moves only by SYSTEM, only once the date is reached; nothing else enters EXPIRED / RETEST_DUE', async () => {
    const expired = await approvedLot({ expiryDate: addDays(TODAY, -1) });
    const notYet = await approvedLot({ expiryDate: addDays(TODAY, 10), retestDate: addDays(TODAY, 5) });
    const move = (lotId: string, from: string, to: string, actor: string) => [
      () => history('inv.lots', lotId, from, to, actor),
      () => client.query(`UPDATE inv.lots SET status = $2 WHERE id = $1`, [lotId, to]),
    ];
    expect(await dbRefusal(users.qcm!, move(expired, 'APPROVED', 'EXPIRED', users.qcm!))).toBe('FORBIDDEN');
    expect(await dbRefusal('1', move(notYet, 'APPROVED', 'EXPIRED', '1'))).toBe('VALIDATION_FAILED');
    expect(await dbRefusal('1', move(notYet, 'APPROVED', 'RETEST_DUE', '1'))).toBe('VALIDATION_FAILED');
    expect(await dbRefusal('1', move(expired, 'APPROVED', 'RETEST_DUE', '1'))).toBe('VALIDATION_FAILED'); // expiry reached → EXPIRED
    expect(await dbRefusal('1', move(expired, 'APPROVED', 'EXPIRED', '1'))).toBe('OK');
    // A QUARANTINE lot does not expire through this path.
    const qcItem = await item('API-QC2', true);
    const q = await approvedLot({ itemId: qcItem, expiryDate: addDays(TODAY, -1) });
    expect(await dbRefusal('1', move(q, 'QUARANTINE', 'EXPIRED', '1'))).toBe('INVALID_TRANSITION');
  });

  it('database: a RETEST request is opened only by SYSTEM in the move to RETEST_DUE, and cancelled only when the lot expires', async () => {
    const lotId = await approvedLot({ expiryDate: addDays(TODAY, 100), retestDate: addDays(TODAY, -1) });
    // Not RETEST_DUE yet / a user / no matching move.
    expect(await dbRefusal('1', [() => client.query(`INSERT INTO qc.sample_requests (lot_id, ref_doc_type, ref_doc_id, status) VALUES ($1, 'RETEST', 1, 'OPEN')`, [lotId])]))
      .toBe('INVALID_TRANSITION');
    expect(await dbRefusal(users.analyst!, [() => client.query(`INSERT INTO qc.sample_requests (lot_id, ref_doc_type, ref_doc_id, status) VALUES ($1, 'RETEST', 1, 'OPEN')`, [lotId])]))
      .toBe('FORBIDDEN');
    await runLotDateSweep();
    const [req] = await requestsOf(lotId);
    expect(await dbRefusal('1', [() => client.query(`INSERT INTO qc.sample_requests (lot_id, ref_doc_type, ref_doc_id, status) VALUES ($1, 'RETEST', $2, 'OPEN')`, [lotId, req!.ref_doc_id])]))
      .toBe('VALIDATION_FAILED'); // the move to RETEST_DUE was not made in this transaction
    expect(await dbRefusal('1', [
      () => history('qc.sample_requests', req!.id, 'OPEN', 'CANCELLED', '1'),
      () => client.query(`UPDATE qc.sample_requests SET status = 'CANCELLED' WHERE id = $1`, [req!.id]),
    ])).toBe('INVALID_TRANSITION');
    expect((await requestsOf(lotId)).map((r) => r.status)).toEqual(['OPEN']);
  });
});
