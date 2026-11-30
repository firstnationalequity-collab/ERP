// M5 task 1 (0043; owner confirmed 2026-11-30): the QC Manager corrects a wrong mfg / expiry / retest date while the
// lot is QUARANTINE or UNDER_TEST, with an APPROVED e-signature, a reason and the supplier's CoA attached to the lot's
// sample request; refused once the lot is APPROVED (or any later status) and for FG lots. Happy paths and every
// refusal through the HTTP endpoints, plus the database guards (expiry / mfg / retest locks, the correction row).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { systemContext, withTransaction } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { companyToday } from '../../../core/dates';
import { permissionKeysForUser } from '../../../core/auth/auth.repo';
import { type Actor } from '../../../core/transition/transition';
import { createLot, fgUnitCost, postMovement } from '../../../engines/inventory';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { requestSample, type SampleRequestSource } from '../sample-requests.service';
import { dateCorrectionSubject } from '../lot-dates.service';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const actors: Record<string, Actor> = {};
const ids: Record<string, string> = {};
const TODAY = companyToday();
let seq = 0;
let idem = 0;

function call(who: string, method: 'get' | 'post' | 'put', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`).set('Idempotency-Key', `ldc-${Date.now()}-${++idem}`);
  return body ? r.send(body) : r;
}
const sig = (meaning: string, reason = 'Expiry typed from the wrong line of the supplier CoA', password = TEST_PASSWORD) => ({
  signature: { password, meaning, reason },
});
const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const upload = (who: string, requestId: string, name = 'supplier-coa.pdf') =>
  request(app).post(`/api/v1/core/attachments/qc.sample_requests/${requestId}`).set('Authorization', `Bearer ${tokens[who]}`)
    .set('Content-Type', 'application/pdf').set('X-File-Name', name).send(pdf);
const correct = (who: string, lotId: string, body: object, meaning = 'APPROVED', password = TEST_PASSWORD) =>
  call(who, 'post', `/qc/lots/${lotId}/date-corrections`, { ...body, ...sig(meaning, undefined, password) });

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
/** Runs SQL as a user and resolves to the refusal code (text before ':'), or 'OK'. */
async function sqlRefusal(userId: string, work: () => Promise<unknown>): Promise<string> {
  try {
    await inTx(userId, work);
    return 'OK';
  } catch (err) {
    return (err as Error).message.split(':')[0]!;
  }
}
const one = async (text: string, params: unknown[] = []) => (await client.query<{ id: string }>(text, params)).rows[0]!.id;
const history = (table: string, id: string, from: string | null, to: string, actor: string) =>
  client.query(`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id) VALUES ($1, $2, $3, $4, $5)`, [
    table, id, from, to, actor,
  ]);
const dates = async (lotId: string) =>
  (await client.query<{ status: string; mfg: string | null; expiry: string | null; retest: string | null }>(
    `SELECT status, to_char(mfg_date, 'YYYY-MM-DD') AS mfg, to_char(expiry_date, 'YYYY-MM-DD') AS expiry, to_char(retest_date, 'YYYY-MM-DD') AS retest
       FROM inv.lots WHERE id = $1`, [lotId],
  )).rows[0]!;
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function periodOf(date: string) {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const fyStart = m >= 7 ? y : y - 1;
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const name = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' });
  return { fy: `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`, no: ((m + 5) % 12) + 1, name: `${name}-${y}`, start: `${date.slice(0, 7)}-01`, end };
}

async function item(code: string, type: string): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status, qc_required) VALUES ($1, $1, $2, $3, $4, 'DRAFT', true) RETURNING id`,
      [code, type, ids.category, ids.uom],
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

async function approveSpec(itemId: string): Promise<void> {
  const created = await call('analyst', 'post', '/qc/specs', { itemId });
  await call('analyst', 'put', `/qc/specs/${created.body.id}/tests`, {
    tests: [{ name: 'Assay (HPLC)', resultType: 'NUMERIC', minValue: '98.0', maxValue: '102.0', unit: '%', isAssay: true }],
  });
  await call('analyst', 'post', `/qc/specs/${created.body.id}/submit`);
  const ok = await call('qcm', 'post', `/qc/specs/${created.body.id}/approve`, sig('APPROVED', 'Checked against BP'));
  expect([created.status, ok.status, ok.body.error]).toEqual([201, 200, undefined]);
}

const BASE = { mfgDate: '2026-01-15', expiryDate: '2028-01-31', retestDate: '2027-01-31' };

/** A lot (GRN, or FG output) with 100 at loc1, its OPEN sample request, and the given dates. */
async function lotWithRequest(o: { itemId: string; fg?: boolean; mfgDate?: string; expiryDate?: string; retestDate?: string } = { itemId: '' }) {
  const who = o.fg ? 'sup' : 'store';
  const source: SampleRequestSource = o.fg ? 'PRODUCTION_OUTPUT' : 'GRN';
  return withTransaction({ userId: actors[who]!.userId, companyId: '1' }, async (tx) => {
    const a = actors[who]!;
    const lot = await createLot(tx, a, {
      source,
      itemId: o.itemId,
      lotNo: `LDC-${++seq}`,
      unitCost: o.fg ? fgUnitCost('500.00', '100') : '10.00',
      mfgDate: o.mfgDate ?? BASE.mfgDate,
      expiryDate: o.expiryDate ?? BASE.expiryDate,
      retestDate: o.retestDate ?? BASE.retestDate,
    });
    await postMovement(tx, a, {
      type: o.fg ? 'OUTPUT' : 'RECEIPT', lotId: lot.id, locationId: ids.loc1!, qty: '100', date: TODAY, refDocType: o.fg ? 'PROD_ORDER' : 'GRN', refDocId: String(seq),
      ...(o.fg ? { value: '500.00' } : {}),
    });
    const req = await requestSample(tx, a, { lotId: lot.id, source, refDocId: String(seq) });
    return { lotId: lot.id, requestId: req.id };
  });
}

/** A lot with its CoA uploaded by the QC Manager. */
async function lotWithCoa(o: Partial<Parameters<typeof lotWithRequest>[0]> = {}) {
  const made = await lotWithRequest({ itemId: ids.api!, ...o });
  const up = await upload('qcm', made.requestId);
  expect([up.status, up.body.error]).toEqual([201, undefined]);
  return { ...made, coaId: up.body.id as string };
}

async function sample(requestId: string) {
  const res = await call('analyst', 'post', `/qc/samples/${requestId}/take`, { locationId: ids.loc1, testQty: '1' });
  expect([res.status, res.body.error]).toEqual([200, undefined]);
  return (res.body.tests as { id: string }[])[0]!.id;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['analyst', ['QC_ANALYST']],
    ['qcm', ['QC_MANAGER']],
    ['qcm2', ['QC_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['sup', ['PRODUCTION_SUPERVISOR']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['qa', ['QA_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['ceo', ['CEO']],
  ] as const) {
    users[name] = await createTestUser({ username: `ldc_${name}`, roleCodes: [...roles] });
    const keys = await withTransaction(systemContext('test'), (tx) => permissionKeysForUser(tx, users[name]!));
    actors[name] = { userId: users[name]!, companyId: '1', permissions: new Set(keys) };
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `ldc_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(`INSERT INTO master.item_categories (code, name) VALUES ('RM', 'Raw material') RETURNING id`);
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('QS', 'Quarantine store') RETURNING id`);
    ids.loc1 = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'Q1', 'Quarantine bay 1') RETURNING id`, [wh]);
  });
  const p = periodOf(TODAY);
  await inTx(users.fm!, async () => {
    const id = await one(
      `INSERT INTO core.fiscal_periods (fiscal_year, period_no, name, start_date, end_date, status) VALUES ($1, $2, $3, $4, $5, 'OPEN') RETURNING id`,
      [p.fy, p.no, p.name, p.start, p.end],
    );
    await history('core.fiscal_periods', id, null, 'OPEN', users.fm!);
  });
  ids.api = await item('LDC-API', 'API');
  ids.exc = await item('LDC-EXC', 'EXCIPIENT');
  ids.fg = await item('LDC-FG', 'FG');
  await approveSpec(ids.api);
});

afterAll(async () => {
  await client.end();
});

describe('correction before QC approval', () => {
  it('QUARANTINE: the QC Manager corrects the expiry with the CoA; old → new recorded, signed, audited; status unchanged', async () => {
    const m = await lotWithCoa();
    const before = await call('qcm', 'get', `/qc/lots/${m.lotId}/date-corrections`);
    expect(before.body).toMatchObject({ lotStatus: 'QUARANTINE', ...BASE, sampleRequestId: m.requestId, canCorrect: true, blockers: [], corrections: [] });
    expect(before.body.coaFiles.map((f: { id: string }) => f.id)).toEqual([m.coaId]);

    const next = { ...BASE, expiryDate: '2027-07-31', retestDate: '2027-01-31' };
    const res = await correct('qcm', m.lotId, { ...next, coaAttachmentId: m.coaId });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.body).toMatchObject({ lotStatus: 'QUARANTINE', ...next });
    expect(res.body.corrections).toHaveLength(1);
    expect(res.body.corrections[0]).toMatchObject({
      lotStatus: 'QUARANTINE', oldExpiryDate: BASE.expiryDate, newExpiryDate: '2027-07-31', oldMfgDate: BASE.mfgDate, newMfgDate: BASE.mfgDate,
      reason: 'Expiry typed from the wrong line of the supplier CoA', coaAttachmentId: m.coaId, correctedBy: users.qcm,
    });
    expect(await dates(m.lotId)).toEqual({ status: 'QUARANTINE', mfg: BASE.mfgDate, expiry: '2027-07-31', retest: '2027-01-31' });

    const signature = (await client.query(
      `SELECT s.meaning, s.subject, s.record_table, s.record_id, s.user_id FROM qc.lot_date_corrections c JOIN core.e_signatures s ON s.id = c.esign_id WHERE c.lot_id = $1`,
      [m.lotId],
    )).rows[0];
    expect(signature).toEqual({
      meaning: 'APPROVED', subject: dateCorrectionSubject(m.lotId, next), record_table: 'inv.lots', record_id: m.lotId, user_id: users.qcm,
    });
    const audit = await client.query(
      `SELECT old_data->>'expiry_date' AS old, new_data->>'expiry_date' AS new FROM core.audit_log
        WHERE table_name = 'inv.lots' AND record_id = $1 AND action = 'UPDATE' ORDER BY id DESC LIMIT 1`,
      [m.lotId],
    );
    expect(audit.rows[0]).toEqual({ old: BASE.expiryDate, new: '2027-07-31' });
  });

  it('UNDER_TEST: corrects the mfg and retest dates (a later expiry fixes a wrong entry, it is not an extension)', async () => {
    const m = await lotWithCoa();
    await sample(m.requestId);
    const next = { mfgDate: '2026-02-10', expiryDate: '2028-06-30', retestDate: '2027-02-10' };
    const res = await correct('qcm2', m.lotId, { ...next, coaAttachmentId: m.coaId });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(await dates(m.lotId)).toEqual({ status: 'UNDER_TEST', mfg: '2026-02-10', expiry: '2028-06-30', retest: '2027-02-10' });
    expect(res.body.corrections[0]).toMatchObject({ lotStatus: 'UNDER_TEST', correctedBy: users.qcm2 });
    // A second correction of the same lot is a new row; the first is never changed.
    const again = await correct('qcm', m.lotId, { ...next, retestDate: '2027-03-10', coaAttachmentId: m.coaId });
    expect([again.status, again.body.corrections.length]).toEqual([201, 2]);
    expect(again.body.corrections[0]).toMatchObject({ newRetestDate: '2027-02-10' });
  });

  it('a non-API lot may clear a date that was entered by mistake', async () => {
    const m = await lotWithCoa({ itemId: ids.exc! });
    const res = await correct('qcm', m.lotId, { ...BASE, retestDate: null, coaAttachmentId: m.coaId });
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect((await dates(m.lotId)).retest).toBeNull();
  });
});

describe('refusals', () => {
  it('only the QC Manager corrects or attaches the CoA (route and service)', async () => {
    const m = await lotWithCoa();
    for (const who of ['analyst', 'qa', 'ceo', 'wm']) {
      const res = await correct(who, m.lotId, { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: m.coaId });
      expect([who, res.status, res.body.error.code]).toEqual([who, 403, 'FORBIDDEN']);
    }
    expect((await upload('analyst', m.requestId)).status).toBe(403);
    const view = await call('analyst', 'get', `/qc/lots/${m.lotId}/date-corrections`);
    expect([view.status, view.body.canCorrect]).toEqual([200, false]);
    expect((await dates(m.lotId)).expiry).toBe(BASE.expiryDate);
  });

  it('a wrong password or meaning is refused and changes nothing', async () => {
    const m = await lotWithCoa();
    const body = { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: m.coaId };
    const bad = await correct('qcm', m.lotId, body, 'APPROVED', 'not-the-password');
    expect([bad.status, bad.body.error.code]).toEqual([403, 'ESIGN_FAILED']);
    const meaning = await correct('qcm', m.lotId, body, 'REVIEWED');
    expect([meaning.status, meaning.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await dates(m.lotId)).expiry).toBe(BASE.expiryDate);
    expect((await client.query(`SELECT 1 FROM qc.lot_date_corrections WHERE lot_id = $1`, [m.lotId])).rowCount).toBe(0);
  });

  it('the CoA is required: none, one from another lot, or a voided one is refused', async () => {
    const m = await lotWithRequest({ itemId: ids.api! });
    const none = await call('qcm', 'get', `/qc/lots/${m.lotId}/date-corrections`);
    expect(none.body.canCorrect).toBe(false);
    expect(none.body.blockers.join(' ')).toMatch(/CoA/);
    const other = await lotWithCoa();
    const res = await correct('qcm', m.lotId, { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: other.coaId });
    expect([res.status, res.body.error.code]).toEqual([422, 'COA_REQUIRED']);

    const own = await upload('qcm', m.requestId);
    const voided = await request(app).post(`/api/v1/core/attachment-files/${own.body.id}/void`).set('Authorization', `Bearer ${tokens.qcm}`)
      .send({ reason: 'Wrong supplier', countersign: { username: 'ldc_qa', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Wrong file' } });
    expect([voided.status, voided.body.error]).toEqual([200, undefined]);
    const res2 = await correct('qcm', m.lotId, { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: own.body.id });
    expect([res2.status, res2.body.error.code]).toEqual([422, 'COA_REQUIRED']);
  });

  it('a correction changes at least one date, keeps valid dates, no future mfg date, an API lot keeps all three', async () => {
    const m = await lotWithCoa();
    const same = await correct('qcm', m.lotId, { ...BASE, coaAttachmentId: m.coaId });
    expect([same.status, same.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const order = await correct('qcm', m.lotId, { ...BASE, expiryDate: '2025-12-31', coaAttachmentId: m.coaId });
    expect([order.status, order.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const retest = await correct('qcm', m.lotId, { ...BASE, retestDate: '2029-01-01', coaAttachmentId: m.coaId });
    expect([retest.status, retest.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const future = await correct('qcm', m.lotId, { ...BASE, mfgDate: addDays(TODAY, 1), coaAttachmentId: m.coaId });
    expect([future.status, future.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const cleared = await correct('qcm', m.lotId, { ...BASE, retestDate: null, coaAttachmentId: m.coaId });
    expect([cleared.status, cleared.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await dates(m.lotId)).toEqual({ status: 'QUARANTINE', mfg: BASE.mfgDate, expiry: BASE.expiryDate, retest: BASE.retestDate });
  });

  it('refused once the lot is APPROVED: the expiry is never changed after QC approval', async () => {
    const m = await lotWithCoa();
    const testId = await sample(m.requestId);
    expect((await call('analyst', 'post', `/qc/samples/${m.requestId}/results`, { results: [{ specTestId: testId, numericValue: '99.5' }] })).status).toBe(200);
    expect((await call('qcm', 'post', `/qc/samples/${m.requestId}/review`, sig('REVIEWED', 'Raw data checked'))).status).toBe(200);
    const ok = await call('qcm2', 'post', `/qc/lots/${m.lotId}/approve`, sig('APPROVED', 'Meets the specification'));
    expect([ok.status, ok.body.error]).toEqual([200, undefined]);

    const view = await call('qcm', 'get', `/qc/lots/${m.lotId}/date-corrections`);
    expect([view.body.lotStatus, view.body.canCorrect]).toEqual(['APPROVED', false]);
    const res = await correct('qcm', m.lotId, { ...BASE, expiryDate: '2029-01-31', coaAttachmentId: m.coaId });
    expect([res.status, res.body.error.code]).toEqual([422, 'EXPIRY_LOCKED']);
    expect((await dates(m.lotId)).expiry).toBe(BASE.expiryDate);
  });

  it('refused once the lot is REJECTED, and for an FG lot (dates come from the batch record)', async () => {
    const m = await lotWithCoa();
    const rej = await call('qcm', 'post', `/qc/lots/${m.lotId}/reject`, {
      category: 'DAMAGED_CONTAINER', description: 'Two drums dented, inner liner torn', ...sig('REJECTED', 'Damaged at receipt'),
    });
    expect([rej.status, rej.body.error]).toEqual([200, undefined]);
    const res = await correct('qcm', m.lotId, { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: m.coaId });
    expect([res.status, res.body.error.code]).toEqual([422, 'EXPIRY_LOCKED']);

    const fg = await lotWithCoa({ itemId: ids.fg!, fg: true });
    const fgRes = await correct('qcm', fg.lotId, { ...BASE, expiryDate: '2027-12-31', coaAttachmentId: fg.coaId });
    expect([fgRes.status, fgRes.body.error.code]).toEqual([422, 'FG_LOT_QA_DECIDES']);
  });
});

describe('database guards (0043)', () => {
  it('expiry, mfg and retest dates never change without a correction in the same transaction', async () => {
    const m = await lotWithCoa();
    expect(await sqlRefusal(users.qcm!, () => client.query(`UPDATE inv.lots SET expiry_date = '2027-12-31' WHERE id = $1`, [m.lotId]))).toBe('EXPIRY_LOCKED');
    expect(await sqlRefusal(users.qcm!, () => client.query(`UPDATE inv.lots SET mfg_date = '2026-01-01' WHERE id = $1`, [m.lotId]))).toBe('RECORD_LOCKED');
    expect(await sqlRefusal(users.qcm!, () => client.query(`UPDATE inv.lots SET retest_date = '2027-03-01' WHERE id = $1`, [m.lotId]))).toBe('RECORD_LOCKED');
    expect(await sqlRefusal('1', () => client.query(`UPDATE inv.lots SET expiry_date = '2027-12-31' WHERE id = $1`, [m.lotId]))).toBe('EXPIRY_LOCKED');
  });

  /** Inserts a correction (with a matching signature) as `who`, then runs `after` in the same transaction. */
  const rawCorrection = (who: string, m: { lotId: string; requestId: string; coaId: string }, next: typeof BASE, after: () => Promise<unknown>, status = 'QUARANTINE') =>
    sqlRefusal(users[who]!, async () => {
      const esign = await one(
        `INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, subject, record_table, record_id)
         VALUES ($1, 'x', 'x', 'APPROVED', 'Wrong entry', qc.date_correction_subject($2, $3, $4, $5), 'inv.lots', $2) RETURNING id`,
        [users[who], m.lotId, next.mfgDate, next.expiryDate, next.retestDate],
      );
      await client.query(
        `INSERT INTO qc.lot_date_corrections (lot_id, lot_status, sample_request_id, old_mfg_date, new_mfg_date, old_expiry_date, new_expiry_date,
                                              old_retest_date, new_retest_date, reason, coa_attachment_id, esign_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Wrong entry', $10, $11)`,
        [m.lotId, status, m.requestId, BASE.mfgDate, next.mfgDate, BASE.expiryDate, next.expiryDate, BASE.retestDate, next.retestDate, m.coaId, esign],
      );
      await after();
    });

  it('a correction row by the key holder with the lot updated commits; without the lot update it is refused at commit', async () => {
    const m = await lotWithCoa();
    const next = { ...BASE, expiryDate: '2027-09-30' };
    expect(await rawCorrection('qcm', m, next, async () => undefined)).toBe('INVALID_TRANSITION');
    expect(await rawCorrection('qcm', m, next, () => client.query(`UPDATE inv.lots SET expiry_date = '2027-10-31' WHERE id = $1`, [m.lotId]))).toBe('EXPIRY_LOCKED');
    expect(await rawCorrection('qcm', m, next, () => client.query(`UPDATE inv.lots SET expiry_date = $2 WHERE id = $1`, [m.lotId, next.expiryDate]))).toBe('OK');
    expect((await dates(m.lotId)).expiry).toBe('2027-09-30');
    expect(await sqlRefusal(users.qcm!, () => client.query(`UPDATE qc.lot_date_corrections SET reason = 'Changed' WHERE lot_id = $1`, [m.lotId]))).toBe('APPEND_ONLY');
    expect(await sqlRefusal(users.qcm!, () => client.query(`DELETE FROM qc.lot_date_corrections WHERE lot_id = $1`, [m.lotId]))).not.toBe('OK');
  });

  it('refuses a correction row from a non-holder, with a wrong subject, or with a lot status other than its own', async () => {
    const m = await lotWithCoa();
    const next = { ...BASE, expiryDate: '2027-09-30' };
    const update = () => client.query(`UPDATE inv.lots SET expiry_date = $2 WHERE id = $1`, [m.lotId, next.expiryDate]);
    expect(await rawCorrection('analyst', m, next, update)).toBe('FORBIDDEN');
    expect(await rawCorrection('qcm', m, next, update, 'UNDER_TEST')).toBe('VALIDATION_FAILED');
    expect(
      await sqlRefusal(users.qcm!, async () => {
        const esign = await one(
          `INSERT INTO core.e_signatures (user_id, signer_username, signer_name, meaning, reason, subject, record_table, record_id)
           VALUES ($1, 'x', 'x', 'APPROVED', 'Wrong entry', 'CORRECT DATES lot 0', 'inv.lots', $2) RETURNING id`,
          [users.qcm, m.lotId],
        );
        await client.query(
          `INSERT INTO qc.lot_date_corrections (lot_id, lot_status, sample_request_id, old_mfg_date, new_mfg_date, old_expiry_date, new_expiry_date,
                                                old_retest_date, new_retest_date, reason, coa_attachment_id, esign_id)
           VALUES ($1, 'QUARANTINE', $2, $3, $3, $4, $5, $6, $6, 'Wrong entry', $7, $8)`,
          [m.lotId, m.requestId, BASE.mfgDate, BASE.expiryDate, next.expiryDate, BASE.retestDate, m.coaId, esign],
        );
      }),
    ).toBe('ESIGN_FAILED');
    expect((await dates(m.lotId)).expiry).toBe(BASE.expiryDate);
  });

  it('the GMP attachment tables in the database match the registered targets (sample requests included)', async () => {
    const { rows } = await client.query<{ t: string[] }>(`SELECT core.gmp_attachment_tables() AS t`);
    expect(rows[0]!.t).toContain('qc.sample_requests');
  });
});
