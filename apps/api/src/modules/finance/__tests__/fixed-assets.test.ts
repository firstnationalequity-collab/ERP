// Fixed assets (owner 2026-12-04, FIN-06; 0091): categories with method and rate, register, capitalisation journal,
// monthly depreciation runs (catch-up, idempotent per month, in order, reversal of the latest only), disposal with
// gain / loss, the register and schedule reports, the balance sheet by category, and the refusals (service and DB).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { testPeriodId } from '../../../test/clock';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const cat: Record<string, string> = {};
let keyNo = 0;

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const act = (who: string, url: string, body?: object) => call(who, 'post', url, body).set('Idempotency-Key', `fa-test-${++keyNo}`);
const sign = (meaning: 'APPROVED' | 'REVERSED', reason = 'Checked by Finance') => ({ password: TEST_PASSWORD, meaning, reason });

/** Σ debit − credit per account code of one journal. */
async function journal(id: string): Promise<Record<string, string>> {
  const { rows } = await client.query<{ code: string; net: string }>(
    `SELECT a.code, sum(l.debit - l.credit)::numeric(18,2)::text AS net FROM fin.journal_lines l JOIN fin.accounts a ON a.id = l.account_id
      WHERE l.entry_id = $1 GROUP BY a.code ORDER BY a.code`,
    [id],
  );
  return Object.fromEntries(rows.map((r) => [r.code, r.net]));
}

async function asset(body: object) {
  const res = await call('acct', 'post', '/fin/assets', body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; docNo: string; status: string };
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['acct', ['ACCOUNTANT']],
    ['fm', ['FINANCE_MANAGER']],
    ['buyer', ['PURCHASE_OFFICER']],
  ] as const) {
    users[name] = await createTestUser({ username: `fa_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `fa_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  const cats = await call('acct', 'get', '/fin/asset-categories');
  expect(cats.status).toBe(200);
  for (const c of cats.body as { id: string; code: string }[]) cat[c.code] = c.id;
});

afterAll(async () => {
  await client.end();
});

describe('fixed assets (owner 2026-12-04, FIN-06)', () => {
  it('registers, capitalises, depreciates monthly, disposes with a loss, and reports by category', async () => {
    expect(Object.keys(cat).sort()).toEqual(['BUILDING', 'FURNITURE', 'IT', 'PLANT', 'VEHICLE']);

    // Register: only the Accountant; residual + opening never above cost.
    expect((await call('buyer', 'post', '/fin/assets', {})).status).toBe(403);
    const tooMuch = await call('acct', 'post', '/fin/assets', {
      name: 'Bad', categoryId: cat.PLANT, acquisitionDate: '2026-07-01', inServiceDate: '2026-07-01', cost: '1000', residualValue: '600', openingAccumulated: '500',
    });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);

    const plant = await asset({ name: 'Tablet press', categoryId: cat.PLANT, location: 'Compression', acquisitionDate: '2026-07-01', inServiceDate: '2026-07-15', cost: '120000' });
    expect(plant.docNo).toMatch(/^FA-\d{5}$/);
    expect(plant.status).toBe('DRAFT');
    // A vehicle brought in with history: 200,000 already depreciated, depreciation from August.
    const van = await asset({
      name: 'Delivery van', categoryId: cat.VEHICLE, acquisitionDate: '2024-01-01', inServiceDate: '2024-01-01', depreciationStart: '2026-08-10',
      cost: '1000000', openingAccumulated: '200000',
    });
    const spare = await asset({ name: 'Spare compressor', categoryId: cat.PLANT, acquisitionDate: '2026-07-01', inServiceDate: '2026-07-01', cost: '5000' });

    // Capitalise: Dr cost / Cr accumulated (opening) / Cr fixed asset clearing.
    expect((await act('acct', `/fin/assets/${plant.id}/capitalise`, { capitalisationDate: '2026-06-30' })).body.error.code).toBe('VALIDATION_FAILED');
    expect((await act('acct', `/fin/assets/${plant.id}/capitalise`, { capitalisationDate: '2026-12-15' })).body.error.code).toBe('VALIDATION_FAILED');
    const p1 = await act('acct', `/fin/assets/${plant.id}/capitalise`, { capitalisationDate: '2026-07-10' });
    expect([p1.status, p1.body.status, p1.body.netBookValue]).toEqual([200, 'ACTIVE', '120000.00']);
    expect(await journal(p1.body.acquisitionJournalId)).toEqual({ '1410': '120000.00', '2140': '-120000.00' });
    const v1 = await act('acct', `/fin/assets/${van.id}/capitalise`, { capitalisationDate: '2026-07-31' });
    expect([v1.status, v1.body.accumulated, v1.body.netBookValue, v1.body.depreciationStart]).toEqual([200, '200000.00', '800000.00', '2026-08-01']);
    expect(await journal(v1.body.acquisitionJournalId)).toEqual({ '1440': '1000000.00', '1441': '-200000.00', '2140': '-800000.00' });
    // A capitalised asset no longer changes; a draft is cancelled with a reason.
    const edit = await call('acct', 'patch', `/fin/assets/${plant.id}`, { name: 'x', categoryId: cat.PLANT, acquisitionDate: '2026-07-01', inServiceDate: '2026-07-15', cost: '1' });
    expect([edit.status, edit.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    expect((await call('acct', 'post', `/fin/assets/${spare.id}/cancel`, { reason: 'Entered twice' })).body.status).toBe('CANCELLED');
    // The category's method, rate and accounts are fixed once it has a capitalised asset.
    const cats = (await call('fm', 'get', '/fin/asset-categories')).body as { id: string; code: string; costAccountId: string; accumAccountId: string; expenseAccountId: string; inUse: boolean }[];
    const plantCat = cats.find((c) => c.code === 'PLANT')!;
    expect(plantCat.inUse).toBe(true);
    const rerate = await call('fm', 'patch', `/fin/asset-categories/${cat.PLANT}`, {
      code: 'PLANT', name: 'Plant', method: 'STRAIGHT_LINE', ratePct: '12', costAccountId: plantCat.costAccountId, accumAccountId: plantCat.accumAccountId, expenseAccountId: plantCat.expenseAccountId,
    });
    expect([rerate.status, rerate.body.error.code]).toEqual([409, 'IN_USE']);
    expect((await call('acct', 'patch', `/fin/asset-categories/${cat.PLANT}`, {})).status).toBe(403);
    // Each category keeps its own accounts.
    const clash = await call('fm', 'post', '/fin/asset-categories', {
      code: 'TOOLS', name: 'Tools', method: 'STRAIGHT_LINE', ratePct: '10', costAccountId: plantCat.costAccountId, accumAccountId: plantCat.accumAccountId, expenseAccountId: plantCat.expenseAccountId,
    });
    expect(clash.status).toBeGreaterThanOrEqual(400);
    expect(clash.body.error.code).toBe('VALIDATION_FAILED');

    // October run catches up July–October (plant) and August–October (van, reducing balance on net book value).
    const oct = await testPeriodId(client, '2026-10-31');
    const r1 = await act('acct', '/fin/depreciation-runs', { periodId: oct });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    // Plant: 120,000 × 10 % / 12 = 1,000 a month. Van: 800,000 × 20 % / 12 = 13,333.33; then 13,111.11; then 12,892.59.
    expect([r1.body.total, r1.body.runDate, r1.body.assetCount]).toEqual(['43337.03', '2026-10-31', 2]);
    expect(await journal(r1.body.journalId)).toEqual({ '1411': '-4000.00', '1441': '-39337.03', '6600': '43337.03' });
    // Idempotent per month: the same run comes back (200), nothing posted twice.
    const again = await act('acct', '/fin/depreciation-runs', { periodId: oct });
    expect([again.status, again.body.id]).toEqual([200, r1.body.id]);
    // Never a month before the latest run, nor a period that has not ended.
    const sep = await act('acct', '/fin/depreciation-runs', { periodId: await testPeriodId(client, '2026-09-30') });
    expect([sep.status, sep.body.error.code]).toEqual([409, 'RUN_OUT_OF_ORDER']);
    const dec = await act('acct', '/fin/depreciation-runs', { periodId: await testPeriodId(client, '2026-12-31') });
    expect([dec.status, dec.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await act('fm', '/fin/depreciation-runs', { periodId: oct })).status).toBe(403);

    const vanNow = (await call('acct', 'get', `/fin/assets/${van.id}`)).body;
    expect([vanNow.accumulated, vanNow.netBookValue, vanNow.depreciatedTo, vanNow.depreciation.length]).toEqual(['239337.03', '760662.97', '2026-10-01', 3]);

    const nov = await testPeriodId(client, '2026-11-30');
    const r2 = await act('acct', '/fin/depreciation-runs', { periodId: nov });
    expect([r2.status, r2.body.total]).toEqual([201, '13677.72']); // 1,000 + 760,662.97 × 20 % / 12 = 12,677.72

    // Disposal: only after the months already depreciated, by a Finance Manager with an e-signature.
    const early = await act('fm', `/fin/assets/${plant.id}/dispose`, { disposalDate: '2026-11-15', proceeds: '110000', signature: sign('APPROVED') });
    expect([early.status, early.body.error.code]).toEqual([422, 'DEPRECIATED_PAST_DISPOSAL']);
    expect((await act('acct', `/fin/assets/${plant.id}/dispose`, { disposalDate: '2026-11-15', proceeds: '110000', signature: sign('APPROVED') })).status).toBe(403);

    // Reversal: Finance Manager, latest run only, e-signature REVERSED.
    expect((await act('acct', `/fin/depreciation-runs/${r2.body.id}/reverse`, { signature: sign('REVERSED') })).status).toBe(403);
    const notLatest = await act('fm', `/fin/depreciation-runs/${r1.body.id}/reverse`, { signature: sign('REVERSED') });
    expect([notLatest.status, notLatest.body.error.code]).toEqual([409, 'RUN_OUT_OF_ORDER']);
    const rev = await act('fm', `/fin/depreciation-runs/${r2.body.id}/reverse`, { signature: sign('REVERSED', 'Disposal in November') });
    expect([rev.status, rev.body.status, rev.body.reversalReason]).toEqual([200, 'REVERSED', 'Disposal in November']);
    const mirror = await client.query<{ id: string }>(`SELECT id FROM fin.journal_entries WHERE reversal_of = $1`, [r2.body.journalId]);
    expect(await journal(mirror.rows[0]!.id)).toEqual({ '1411': '1000.00', '1441': '12677.72', '6600': '-13677.72' });

    // Dispose: accumulated 4,000, NBV 116,000, proceeds 110,000: loss 6,000.
    const d = await act('fm', `/fin/assets/${plant.id}/dispose`, { disposalDate: '2026-11-15', proceeds: '110000', signature: sign('APPROVED', 'Sold to a supplier') });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect([d.body.status, d.body.accumulatedAtDisposal, d.body.disposalGain, d.body.netBookValue, d.body.disposalReason]).toEqual(['DISPOSED', '4000.00', '-6000.00', '0.00', 'Sold to a supplier']);
    expect(await journal(d.body.disposalJournalId)).toEqual({ '1120': '110000.00', '1410': '-120000.00', '1411': '4000.00', '6610': '6000.00' });
    // A run holding a disposed asset is no longer reversed.
    const inUse = await act('fm', `/fin/depreciation-runs/${r1.body.id}/reverse`, { signature: sign('REVERSED') });
    expect([inUse.status, inUse.body.error.code]).toEqual([409, 'IN_USE']);
    // November again: the van only (a new run; the reversed one stays on record).
    const r3 = await act('acct', '/fin/depreciation-runs', { periodId: nov });
    expect([r3.status, r3.body.total, r3.body.assetCount]).toEqual([201, '12677.72', 1]);
    expect(r3.body.id).not.toBe(r2.body.id);

    // Register as of 30-11: the van in use, the press disposed (not in the totals).
    const reg = await call('acct', 'get', '/fin/reports/fixed-asset-register?to=2026-11-30');
    expect(reg.status).toBe(200);
    const regRows = reg.body.rows as { key: string; cells: Record<string, string> }[];
    expect(regRows.find((r) => r.key === van.id)!.cells).toMatchObject({ cost: '1000000.00', accumulated: '252014.75', nbv: '747985.25', status: 'In use' });
    expect(regRows.find((r) => r.key === plant.id)!.cells.status).toBe('Disposed 15-11-2026');
    expect(regRows.find((r) => r.key === 'total')!.cells).toMatchObject({ cost: '1000000.00', accumulated: '252014.75', nbv: '747985.25' });
    // As of 31-10 the November run is not in yet.
    const regOct = await call('acct', 'get', '/fin/reports/fixed-asset-register?to=2026-10-31');
    expect((regOct.body.rows as { key: string; cells: Record<string, string> }[]).find((r) => r.key === 'total')!.cells.nbv).toBe('876662.97');

    // Schedule: posted months from the runs, projected after them.
    const sch = await call('acct', 'get', '/fin/reports/depreciation-schedule?from=2026-10-01&to=2027-01-31');
    expect(sch.status).toBe(200);
    const vanRows = (sch.body.rows as { cells: Record<string, string> }[]).filter((r) => r.cells.docNo === van.docNo).map((r) => [r.cells.month, r.cells.basis, r.cells.amount]);
    expect(vanRows).toEqual([
      ['10-2026', 'Posted', '12892.59'],
      ['11-2026', 'Posted', '12677.72'],
      ['12-2026', 'Projected', '12466.42'],
      ['01-2027', 'Projected', '12258.65'],
    ]);

    // Balance sheet: fixed assets by category, from the category accounts.
    const bs = await call('acct', 'get', '/fin/reports/balance-sheet?to=2026-11-30');
    const vehicles = (bs.body.rows as { key: string; cells: Record<string, string> }[]).find((r) => r.key === 'fixed-assets-VEHICLE')!;
    expect(vehicles.cells.balance).toBe('747985.25');
    expect(vehicles.cells.name).toContain('cost 1000000.00 less accumulated depreciation 252014.75');
    expect((bs.body.rows as { key: string; cells: Record<string, string> }[]).find((r) => r.key === 'difference')!.cells.balance).toBe('0.00');
  });

  it('database: a capitalised asset never changes, a month is depreciated once, a run is created POSTED', async () => {
    const { rows } = await client.query<{ id: string }>(`SELECT id FROM fin.fixed_assets WHERE status = 'ACTIVE' LIMIT 1`);
    const id = rows[0]!.id;
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [users.fm]);
    await expect(client.query(`UPDATE fin.fixed_assets SET cost = cost + 1 WHERE id = $1`, [id])).rejects.toThrow(/RECORD_LOCKED/);
    await client.query('ROLLBACK');

    const line = await client.query<{ run_id: string; asset_id: string; month: string }>(
      `SELECT l.run_id, l.asset_id, l.month::text FROM fin.depreciation_lines l JOIN fin.depreciation_runs r ON r.id = l.run_id
        JOIN fin.fixed_assets f ON f.id = l.asset_id WHERE r.status = 'POSTED' AND f.status = 'ACTIVE' LIMIT 1`,
    );
    const l = line.rows[0]!;
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [users.acct]);
    await expect(client.query(`INSERT INTO fin.depreciation_lines (run_id, asset_id, month, amount) VALUES ($1, $2, $3, 1)`, [l.run_id, l.asset_id, l.month])).rejects.toThrow(
      /already depreciated|duplicate key/,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [users.acct]);
    await expect(client.query(`UPDATE fin.depreciation_lines SET amount = amount + 1 WHERE run_id = $1`, [l.run_id])).rejects.toThrow();
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true), set_config('app.company_id', '1', true)`, [users.acct]);
    const period = await testPeriodId(client, '2026-07-31');
    await expect(
      client.query(`INSERT INTO fin.depreciation_runs (period_id, period_month, run_date, total, status) VALUES ($1, '2026-07-01', '2026-07-31', 0, 'POSTED')`, [period]),
    ).rejects.toThrow(/RUN_OUT_OF_ORDER/);
    await client.query('ROLLBACK');
  });
});
