// Owner decision 2026-11-30 (0042): an EXPIRED lot is moved to REJECTED before disposal — material lots by the QC
// Manager (qc.lot.change_status, e-signature, reason category EXPIRED), FG and return lots by the QA Manager
// (qa.lot.reject_fg, e-signature, reason category EXPIRED) — then the normal witnessed disposal applies. EXPIRED never
// returns to APPROVED and the expiry date is never changed. Also 0042's database map of every lot move by key
// (inv.lot_moves()): → HOLD and HOLD → APPROVED now need qa.lot.hold (and the lift an e-signature) in the database too.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { companyToday } from '../../../core/dates';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import type { Actor, TransitionMap } from '../../../core/transition/transition';
import { createLot, createReturnLot, fgUnitCost, LotDateMoves, LotDisposalMoves, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { moveLotForTest } from '../../../test/lot-fixtures';
import { runLotDateSweep } from '../../../jobs/lot-dates.job';
import { QcLotMoves } from '../../qc/samples.service';
import { QaLotMoves } from '../lots.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
const PAST = '2026-01-31';
let seq = 0;

const call = (who: string, method: 'get' | 'post', url: string, body?: object) => {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
};
const sig = (meaning = 'REJECTED', reason = 'Past its expiry date') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });
const qcReject = (who: string, lotId: string, extra: object = { category: 'EXPIRED' }, meaning = 'REJECTED') =>
  call(who, 'post', `/qc/lots/${lotId}/reject`, { ...sig(meaning), ...extra });
const qaReject = (who: string, lotId: string, extra: object = { category: 'EXPIRED' }, meaning = 'REJECTED') =>
  call(who, 'post', `/qa/lots/${lotId}/reject`, { ...sig(meaning), ...extra });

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
/** The error code the statements raise (P0001 'CODE: message'), or 'OK'. Always rolled back. */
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
const history = (id: string, from: string, to: string, actor: string, esignId: string | null = null, reason: string | null = 'Test') =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id, esign_id, reason) VALUES ('inv.lots', $1, $2, $3, $4, $5, $6)`, [
    id, from, to, actor, esignId, reason,
  ]);
const esign = (lotId: string, userId: string, meaning: string) =>
  one(`INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, record_table, record_id)
       SELECT id, username, full_name, $2, 'Test', 'inv.lots', $3 FROM core.users WHERE id = $1 RETURNING id`, [userId, meaning, lotId]);
const setStatus = (lotId: string, to: string) => client.query(`UPDATE inv.lots SET status = $1 WHERE id = $2`, [to, lotId]);
const statusOf = async (lotId: string) => (await client.query<{ status: string }>(`SELECT status FROM inv.lots WHERE id = $1`, [lotId])).rows[0]!.status;

async function item(code: string, type: string, qcRequired: boolean): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, $2, $3, $4, 'DRAFT', $5) RETURNING id`,
      [code, type, ids.category, ids.uom, qcRequired],
    );
    await client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('master.items', $1, NULL, 'DRAFT', $2)`, [i, users.wm]);
    return i;
  });
  await inTx(users.qa!, async () => {
    await client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('master.items', $1, 'DRAFT', 'ACTIVE', $2)`, [id, users.qa]);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** A material lot of the no-QC item (created APPROVED at GRN) with 10 in stock, expiry `expiryDate`. */
async function materialLot(expiryDate: string): Promise<string> {
  const a = actors.store!;
  return withTransaction({ userId: a.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, a, { source: 'GRN', itemId: ids.rm!, lotNo: `X-${++seq}`, unitCost: '10.00', expiryDate });
    await postMovement(tx, a, { type: 'RECEIPT', lotId: lot.id, locationId: ids.loc1!, qty: '10', date: TODAY, refDocType: 'GRN', refDocId: String(seq) });
    return lot.id;
  });
}

/** An FG output lot with 10 in stock, walked to RELEASED (QA release is M7: test fixture by the key holder). */
async function releasedFgLot(expiryDate: string): Promise<string> {
  const a = actors.sup!;
  const id = await withTransaction({ userId: a.userId, companyId: '1' }, async (tx) => {
    const lot = await createLot(tx, a, { source: 'PRODUCTION_OUTPUT', itemId: ids.fg!, lotNo: `XF-${++seq}`, unitCost: fgUnitCost('100.00', '10'), expiryDate });
    await postMovement(tx, a, { type: 'OUTPUT', lotId: lot.id, locationId: ids.loc1!, qty: '10', date: TODAY, refDocType: 'PROD_ORDER', refDocId: String(seq), value: '100.00' });
    return lot.id;
  });
  await moveLotForTest(id, 'UNDER_TEST', 'RELEASED');
  return id;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['qcm', ['QC_MANAGER']],
    ['analyst', ['QC_ANALYST']],
    ['store', ['STOREKEEPER']],
    ['sup', ['PRODUCTION_SUPERVISOR']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['ceo', ['CEO']],
    ['fm', ['FINANCE_MANAGER']],
  ] as const) {
    users[name] = await createTestUser({ username: `exp_${name}`, roleCodes: [...roles] });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users[name]!));
    actors[name] = { userId: users[name]!, companyId: '1', permissions: new Set(keys) };
    tokens[name] = (await request(app).post('/api/v1/core/auth/login').send({ username: `exp_${name}`, password: TEST_PASSWORD })).body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(`INSERT INTO master.item_categories (code, name) VALUES ('RM', 'Raw material') RETURNING id`);
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MS', 'Main store') RETURNING id`);
    ids.loc1 = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'A1', 'Bay A1') RETURNING id`, [wh]);
  });
  const [y, m] = TODAY.split('-').map(Number) as [number, number];
  const fyStart = m >= 7 ? y : y - 1;
  await inTx(users.fm!, async () => {
    const id = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [`${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, ((m + 5) % 12) + 1, `P-${TODAY.slice(0, 7)}`, `${TODAY.slice(0, 7)}-01`, new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)],
    );
    await client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ('core.fiscal_periods', $1, NULL, 'OPEN', $2)`, [id, users.fm]);
  });
  ids.rm = await item('EXP-API', 'API', false);
  ids.fg = await item('EXP-FG', 'FG', true);
});

afterAll(async () => {
  await client.end();
});

describe('expired material lots: the QC Manager rejects them (category EXPIRED), then disposal', () => {
  it('the nightly job expires the lot; QC rejects it with category EXPIRED (no description needed); nothing brings it back', async () => {
    const lot = await materialLot(PAST);
    await runLotDateSweep(TODAY);
    expect(await statusOf(lot)).toBe('EXPIRED');
    const queue = await call('qcm', 'get', '/qc/lots');
    expect(queue.body.items.find((x: { lotId: string }) => x.lotId === lot)).toMatchObject({ lotStatus: 'EXPIRED', canApprove: false, canReject: true, rejectNeedsCategory: true });

    const res = await qcReject('qcm', lot);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body).toMatchObject({ lotStatus: 'REJECTED' });
    expect(res.body.history).toMatchObject([{ fromStatus: 'EXPIRED', decision: 'REJECTED', rejectCategory: 'EXPIRED', rejectDescription: null, sampleRequestId: null, decidedBy: users.qcm }]);
    const { rows: h } = await client.query(
      `SELECT h.actor_id, s.meaning FROM core.status_history h JOIN core.e_signatures s ON s.id = h.esign_id
        WHERE h.entity_table = 'inv.lots' AND h.entity_id = $1 AND h.from_status = 'EXPIRED'`, [lot]);
    expect(h).toEqual([{ actor_id: users.qcm, meaning: 'REJECTED' }]);
    // REJECTED moves on only by the witnessed disposal: no approval, no QA lift.
    expect((await call('qcm', 'post', `/qc/lots/${lot}/approve`, sig('APPROVED'))).body.error.code).toBe('INVALID_TRANSITION');
  });

  it('refuses another category, no category, the wrong meaning, a non-holder, and EXPIRED for a lot not yet expired', async () => {
    const lot = await materialLot(PAST);
    await runLotDateSweep(TODAY);
    const other = await qcReject('qcm', lot, { category: 'OTHER', description: 'Stored too long in the warehouse' });
    expect([other.status, other.body.error.code, other.body.error.details.field]).toEqual([400, 'VALIDATION_FAILED', 'category']);
    const none = await qcReject('qcm', lot, {});
    expect([none.status, none.body.error.code]).toEqual([422, 'QC_REJECT_CATEGORY_REQUIRED']);
    expect((await qcReject('qcm', lot, { category: 'EXPIRED' }, 'APPROVED')).body.error.code).toBe('VALIDATION_FAILED');
    for (const who of ['qa', 'analyst', 'ceo', 'wm']) expect([who, (await qcReject(who, lot)).status]).toEqual([who, 403]);
    // QA does not reject a material lot.
    const qa = await qaReject('qa', lot);
    expect([qa.status, qa.body.error.code]).toEqual([422, 'MATERIAL_LOT_QC_DECIDES']);
    expect((await call('qa', 'get', `/qa/lots/${lot}`)).body.error.code).toBe('MATERIAL_LOT_QC_DECIDES');
    // The approval path stays shut for an EXPIRED lot.
    expect((await call('qcm', 'post', `/qc/lots/${lot}/approve`, sig('APPROVED'))).body.error.code).toBe('INVALID_TRANSITION');
    expect(await statusOf(lot)).toBe('EXPIRED');

    // A lot QA put on HOLD before its expiry: category EXPIRED is refused until the date is reached.
    const held = await materialLot('2099-12-31');
    await moveLotForTest(held, 'HOLD');
    const early = await qcReject('qcm', held);
    expect([early.status, early.body.error.code]).toEqual([422, 'LOT_NOT_EXPIRED']);
  });
});

describe('expired FG and return lots: the QA Manager rejects them (category EXPIRED)', () => {
  it('a RELEASED FG lot past expiry becomes EXPIRED overnight; QA rejects it with an e-signature', async () => {
    const lot = await releasedFgLot(PAST);
    await runLotDateSweep(TODAY);
    expect(await statusOf(lot)).toBe('EXPIRED');
    const list = await call('qa', 'get', '/qa/lots/expired');
    expect(list.body.items.find((x: { lotId: string }) => x.lotId === lot)).toMatchObject({ kind: 'FG', lotStatus: 'EXPIRED', onHand: '10.0000', rejection: null });

    const res = await qaReject('qa', lot, { category: 'EXPIRED', description: 'Expired in the FG store, to be destroyed' });
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body).toMatchObject({ lotStatus: 'REJECTED', rejection: { reasonCategory: 'EXPIRED', reason: 'Past its expiry date', decidedBy: users.qa } });
    const { rows } = await client.query(`SELECT from_status, reason_category FROM qa.lot_rejections WHERE lot_id = $1`, [lot]);
    expect(rows).toEqual([{ from_status: 'EXPIRED', reason_category: 'EXPIRED' }]);
    expect((await qaReject('qa', lot)).body.error.code).toBe('INVALID_TRANSITION');
  });

  it('a customer-return lot re-released and then expired is rejected by QA too', async () => {
    const original = await releasedFgLot('2026-02-28');
    const ret = await withTransaction({ userId: users.wm!, companyId: '1' }, (tx) => createReturnLot(tx, actors.wm!, { originalLotId: original }));
    await moveLotForTest(ret.id, 'RELEASED');
    await runLotDateSweep(TODAY);
    expect(await statusOf(ret.id)).toBe('EXPIRED');
    const res = await qaReject('qa', ret.id);
    expect([res.status, res.body.error, res.body.kind, res.body.lotStatus]).toEqual([200, undefined, 'RETURN', 'REJECTED']);
  });

  it('refuses QC on an FG lot, a non-holder, the wrong meaning, and a lot that is not EXPIRED', async () => {
    const lot = await releasedFgLot(PAST);
    await runLotDateSweep(TODAY);
    expect((await qcReject('qcm', lot)).body.error.code).toBe('FG_LOT_QA_DECIDES');
    for (const who of ['qcm', 'wm', 'ceo']) expect([who, (await qaReject(who, lot)).status]).toEqual([who, 403]);
    expect((await qaReject('qa', lot, { category: 'EXPIRED' }, 'APPROVED')).body.error.code).toBe('VALIDATION_FAILED');
    expect((await qaReject('qa', lot, { category: 'OTHER' })).status).toBe(400);
    const fresh = await releasedFgLot('2099-12-31');
    const notExpired = await qaReject('qa', fresh);
    expect([notExpired.status, notExpired.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    expect(await statusOf(lot)).toBe('EXPIRED');
  });
});

describe('database (0042)', () => {
  it('EXPIRED leaves only for REJECTED, with the decision record; the expiry date never changes', async () => {
    const lot = await materialLot(PAST);
    const fg = await releasedFgLot(PAST);
    await runLotDateSweep(TODAY);
    // Back to APPROVED / RELEASED: no such move, whoever asks.
    expect(await dbRefusal(users.qcm!, [async () => history(lot, 'EXPIRED', 'APPROVED', users.qcm!, await esign(lot, users.qcm!, 'APPROVED')), () => setStatus(lot, 'APPROVED')])).toBe('INVALID_TRANSITION');
    expect(await dbRefusal(users.qa!, [async () => history(fg, 'EXPIRED', 'RELEASED', users.qa!, await esign(fg, users.qa!, 'RELEASED')), () => setStatus(fg, 'RELEASED')])).toBe('INVALID_TRANSITION');
    // EXPIRED → REJECTED with a valid key and signature but no disposition / QA rejection row.
    expect(await dbRefusal(users.qcm!, [async () => history(lot, 'EXPIRED', 'REJECTED', users.qcm!, await esign(lot, users.qcm!, 'REJECTED')), () => setStatus(lot, 'REJECTED')])).toBe('INVALID_TRANSITION');
    expect(await dbRefusal(users.qa!, [async () => history(fg, 'EXPIRED', 'REJECTED', users.qa!, await esign(fg, users.qa!, 'REJECTED')), () => setStatus(fg, 'REJECTED')])).toBe('INVALID_TRANSITION');
    // The QC Manager does not reject an FG lot here (key), the QA Manager does not reject a material lot (row).
    expect(await dbRefusal(users.qcm!, [async () => history(fg, 'EXPIRED', 'REJECTED', users.qcm!, await esign(fg, users.qcm!, 'REJECTED')), () => setStatus(fg, 'REJECTED')])).toBe('FORBIDDEN');
    expect(await dbRefusal(users.qa!, [async () => {
      const s = await esign(lot, users.qa!, 'REJECTED');
      await client.query(`INSERT INTO qa.lot_rejections (lot_id, from_status, reason_category, reason, esign_id) VALUES ($1, 'EXPIRED', 'EXPIRED', 'Test', $2)`, [lot, s]);
    }])).toBe('MATERIAL_LOT_QC_DECIDES');
    // A QA rejection row leaves the lot REJECTED in the same transaction (checked at commit).
    expect(await dbRefusal(users.qa!, [async () => {
      const s = await esign(fg, users.qa!, 'REJECTED');
      await client.query(`INSERT INTO qa.lot_rejections (lot_id, from_status, reason_category, reason, esign_id) VALUES ($1, 'EXPIRED', 'EXPIRED', 'Test', $2)`, [fg, s]);
    }])).toBe('INVALID_TRANSITION');
    // ... and with the move and the row together it goes through.
    expect(await dbRefusal(users.qa!, [async () => {
      const s = await esign(fg, users.qa!, 'REJECTED');
      await client.query(`INSERT INTO qa.lot_rejections (lot_id, from_status, reason_category, reason, esign_id) VALUES ($1, 'EXPIRED', 'EXPIRED', 'Test', $2)`, [fg, s]);
      await history(fg, 'EXPIRED', 'REJECTED', users.qa!, s);
      await setStatus(fg, 'REJECTED');
    }])).toBe('OK');
    // A QC disposition from EXPIRED names category EXPIRED; EXPIRED is not given to a lot before its expiry date.
    expect(await dbRefusal(users.qcm!, [async () => {
      const s = await esign(lot, users.qcm!, 'REJECTED');
      await client.query(`INSERT INTO qc.dispositions (lot_id, from_status, decision, reason, reject_category, reject_description, esign_id) VALUES ($1, 'EXPIRED', 'REJECTED', 'Test', 'OTHER', 'Not the expiry category', $2)`, [lot, s]);
    }])).toMatch(/check constraint|disposition_expired_rejects/);
    const fresh = await materialLot('2099-12-31');
    await moveLotForTest(fresh, 'HOLD');
    expect(await dbRefusal(users.qcm!, [async () => {
      const s = await esign(fresh, users.qcm!, 'REJECTED');
      await client.query(`INSERT INTO qc.dispositions (lot_id, from_status, decision, reason, reject_category, esign_id) VALUES ($1, 'HOLD', 'REJECTED', 'Test', 'EXPIRED', $2)`, [fresh, s]);
    }])).toBe('LOT_NOT_EXPIRED');
    // Expiry is never extended (nor changed at all), not even by SYSTEM.
    expect(await dbRefusal('1', [() => client.query(`UPDATE inv.lots SET expiry_date = '2099-12-31' WHERE id = $1`, [lot])])).toBe('EXPIRY_LOCKED');
    expect(await dbRefusal('1', [() => client.query(`UPDATE inv.lots SET expiry_date = '2026-01-01' WHERE id = $1`, [fresh])])).toBe('EXPIRY_LOCKED');
  });

  it('HOLD and its lift are checked by key in the database (the gap noted 27-11): qa.lot.hold, and the lift e-signed', async () => {
    const lot = await materialLot('2099-12-31');
    // → HOLD by someone without qa.lot.hold (SYSTEM, the QC Manager, the CEO), or without a reason.
    for (const who of ['1', users.qcm!, users.ceo!]) {
      expect([who, await dbRefusal(who, [() => history(lot, 'APPROVED', 'HOLD', who), () => setStatus(lot, 'HOLD')])]).toEqual([who, 'FORBIDDEN']);
    }
    expect(await dbRefusal(users.qa!, [() => history(lot, 'APPROVED', 'HOLD', users.qa!, null, null), () => setStatus(lot, 'HOLD')])).toBe('VALIDATION_FAILED');
    expect(await dbRefusal(users.qa!, [() => history(lot, 'APPROVED', 'HOLD', users.qa!), () => setStatus(lot, 'HOLD')])).toBe('OK');
    await inTx(users.qa!, async () => {
      await history(lot, 'APPROVED', 'HOLD', users.qa!);
      await setStatus(lot, 'HOLD');
    });
    // HOLD → APPROVED: the QA Manager's own APPROVED e-signature on the lot.
    expect(await dbRefusal(users.qa!, [() => history(lot, 'HOLD', 'APPROVED', users.qa!), () => setStatus(lot, 'APPROVED')])).toBe('ESIGN_FAILED');
    expect(await dbRefusal(users.qa!, [async () => history(lot, 'HOLD', 'APPROVED', users.qa!, await esign(lot, users.qcm!, 'APPROVED')), () => setStatus(lot, 'APPROVED')])).toBe('ESIGN_FAILED');
    expect(await dbRefusal(users.qcm!, [async () => history(lot, 'HOLD', 'APPROVED', users.qcm!, await esign(lot, users.qcm!, 'APPROVED')), () => setStatus(lot, 'APPROVED')])).toBe('FORBIDDEN');
    expect(await dbRefusal(users.qa!, [async () => history(lot, 'HOLD', 'APPROVED', users.qa!, await esign(lot, users.qa!, 'APPROVED')), () => setStatus(lot, 'APPROVED')])).toBe('OK');
    // An FG lot on HOLD never goes to APPROVED; a material lot is never RELEASED (no such moves).
    const fg = await releasedFgLot('2099-12-31');
    expect(await dbRefusal(users.qa!, [() => history(fg, 'RELEASED', 'HOLD', users.qa!), () => setStatus(fg, 'HOLD')])).toBe('INVALID_TRANSITION');
  });

  it('every lot move in the TypeScript maps is in inv.lot_moves() with the same key and e-signature meaning', async () => {
    const { rows } = await client.query<{ from_status: string; to_status: string; scope: string; permission_key: string; esign_meaning: string | null }>(
      `SELECT * FROM inv.lot_moves()`);
    const maps: TransitionMap<string>[] = [QcLotMoves, LotDateMoves, LotDisposalMoves, QaLotMoves];
    for (const map of maps) {
      for (const m of map.moves) {
        if (m.from === null) continue;
        // A from → to pair may have one row per scope (e.g. UNDER_TEST → REJECTED: QC for material, QA for FG).
        const match = rows.some((r) => r.from_status === m.from && r.to_status === m.to && r.permission_key === m.permission && r.esign_meaning === (m.esign?.[0] ?? null));
        expect([m.from, m.to, m.permission, match]).toEqual([m.from, m.to, m.permission, true]);
      }
    }
  });
});
