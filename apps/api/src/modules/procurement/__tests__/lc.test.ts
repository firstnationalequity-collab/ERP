// Letters of credit (owner 2026-12-04, PRC-05; 0090): LC margin deposit, bank charges, retirement, margin refund with
// their journals; a vendor payment through the LC settles LC retirement clearing; a landed cost names the LC;
// reversal by the Finance Manager; close; and every refusal (service and database).
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { companyToday } from '../../../core/dates';
import { createGrnThroughGate } from '../../../test/gate-pass-fixtures';
import { mappedCategorySql } from '../../../test/inventory-accounts';
import { orderAgainstRequisition } from '../../../test/purchase-order-fixtures';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const types: Record<string, string> = {};
const tax: Record<string, string> = {};

const PO_DATE = '2026-11-02';
const GRN_DATE = '2026-11-04';
const INV_DATE = '2026-11-06';
const PAY_DATE = '2026-11-10';
let keyNo = 0;
let invNo = 0;

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const act = (who: string, url: string, body?: object) => call(who, 'post', url, body).set('Idempotency-Key', `lc-test-${++keyNo}`);
const sign = (meaning: 'APPROVED' | 'REJECTED' | 'REVERSED', reason = 'Checked against the bill') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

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

async function vendor(code: string, opts: { foreign?: boolean; currency?: string; terms?: number } = {}): Promise<string> {
  const id = await inTx(users.buyer!, async () => {
    const v = await one(
      `INSERT INTO master.vendors (code, name, ntn, is_foreign, country, currency, payment_terms_days, status)
       VALUES ($1, $1, $2, $3, $4, $5, $6, 'DRAFT') RETURNING id`,
      [code, opts.foreign ? null : '1234567', opts.foreign ?? false, opts.foreign ? 'CN' : 'PK', opts.currency ?? 'PKR', opts.terms ?? 0],
    );
    await history('master.vendors', v, null, 'DRAFT', users.buyer!);
    return v;
  });
  await inTx(users.pm!, async () => {
    await history('master.vendors', id, 'DRAFT', 'ACTIVE', users.pm!);
    await client.query(`UPDATE master.vendors SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

async function spareItem(code: string): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(
      `INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, 'SPARE', $2, $3, 'DRAFT') RETURNING id`,
      [code, ids.category, ids.uom],
    );
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  await inTx(users.pm!, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', users.pm!);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** PO (approved) → GRN (posted) of a spare: lot APPROVED, no QC. */
async function received(qty: string, unitPrice: string, opts: { vendorId?: string; currency?: string; charges?: object[] } = {}) {
  const imp = opts.currency && opts.currency !== 'PKR';
  const po = await orderAgainstRequisition(app, tokens.buyer!, {
    poDate: PO_DATE,
    vendorId: opts.vendorId ?? ids.vendor,
    poType: imp ? 'IMPORT' : 'LOCAL',
    currency: opts.currency ?? 'PKR',
    ...(imp ? { incoterm: 'CIF' } : {}),
    lines: [{ itemId: ids.spare, qty, unitPrice }],
  });
  expect(po.status).toBe(201);
  expect((await call('buyer', 'post', `/purch/pos/${po.body.id}/submit`)).status).toBe(200);
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM core.approvals WHERE doc_table = 'purch.purchase_orders' AND doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [po.body.id],
  );
  expect((await call('pm', 'post', `/core/approvals/${rows[0]!.id}/approve`, sign('APPROVED'))).status).toBe(200);
  const grn = await createGrnThroughGate(app, tokens.store!, {
    poId: po.body.id,
    grnDate: GRN_DATE,
    locationId: ids.loc,
    lines: [{ poLineId: po.body.lines[0].id, qty, manufacturer: 'Spares Co' }],
  });
  expect(grn.status).toBe(201);
  for (const c of opts.charges ?? []) expect((await call('buyer', 'post', '/purch/landed-costs', { grnId: grn.body.id, chargeDate: GRN_DATE, ...c })).status).toBe(201);
  const posted = await act('store', `/purch/grns/${grn.body.id}/post`);
  expect([posted.status, posted.body.error]).toEqual([200, undefined]);
  return {
    poId: po.body.id as string,
    grnId: grn.body.id as string,
    grnLineId: posted.body.lines[0].id as string,
    charges: (posted.body.landedCosts as { id: string; chargeTypeCode: string }[]) ?? [],
  };
}
async function journalOf(sourceType: string, sourceId: string) {
  const { rows } = await client.query(
    `SELECT a.code, sum(jl.debit)::text AS dr, sum(jl.credit)::text AS cr, max(jl.vendor_id) AS vendor
       FROM fin.journal_lines jl JOIN fin.journal_entries je ON je.id = jl.entry_id JOIN fin.accounts a ON a.id = jl.account_id
      WHERE je.source_type = $1 AND je.source_id = $2 AND je.status = 'POSTED'
      GROUP BY a.code ORDER BY a.code`,
    [sourceType, sourceId],
  );
  return rows;
}
const accountBalance = async (code: string) =>
  new Decimal(
    (
      await client.query<{ v: string }>(
        `SELECT coalesce(sum(jl.credit - jl.debit), 0)::text AS v FROM fin.journal_lines jl JOIN fin.journal_entries je ON je.id = jl.entry_id
           JOIN fin.accounts a ON a.id = jl.account_id WHERE a.code = $1 AND je.status IN ('POSTED', 'REVERSED')`,
        [code],
      )
    ).rows[0]!.v,
  ).toFixed(2);

/** One person (`who`) approves, or by default the fixed chain CFO → Director → Managing Director (core enhancement 3). */
async function approvePayment(paymentId: string, who?: string) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM core.approvals WHERE doc_table = 'purch.vendor_payments' AND doc_id = $1 ORDER BY id DESC LIMIT 1`,
    [paymentId],
  );
  let res!: request.Response;
  for (const step of who ? [who] : ['cfo', 'dir', 'md']) {
    res = await call(step, 'post', `/core/approvals/${rows[0]!.id}/approve`, sign('APPROVED', 'Payment checked'));
    if (res.status !== 200) break;
  }
  return res;
}

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  for (const [name, roles] of [
    ['buyer', ['PURCHASE_OFFICER']],
    ['pm', ['PURCHASE_MANAGER']],
    ['fm', ['FINANCE_MANAGER']],
    ['store', ['STOREKEEPER']],
    ['wm', ['WAREHOUSE_MANAGER']],
    ['acct', ['ACCOUNTANT']],
    ['ap', ['AP_OFFICER']],
    ['cfo', ['CFO']],
    ['dir', ['DIRECTOR']],
    ['md', ['MANAGING_DIRECTOR']],
  ] as const) {
    users[name] = await createTestUser({ username: `lc_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `lc_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('NOS', 'Numbers') RETURNING id`);
    ids.category = await one(mappedCategorySql('SP', 'Spares'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'BAY', 'Receiving bay') RETURNING id`, [wh]);
  });
  ids.vendor = await vendor('V-LOCAL', { terms: 30 });
  ids.usdVendor = await vendor('V-CN', { foreign: true, currency: 'USD', terms: 60 });
  ids.spare = await spareItem('SP-1');
  for (const [date, rate] of [[PO_DATE, '279.500000'], [GRN_DATE, '280.000000'], [INV_DATE, '282.000000'], [PAY_DATE, '285.000000']]) {
    expect((await call('fm', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: date, rate, source: 'SBP' })).status).toBe(200);
  }
  for (const t of (await call('buyer', 'get', '/purch/landed-cost-types')).body as { id: string; code: string }[]) types[t.code] = t.id;
});

afterAll(async () => {
  await client.end();
});

const lcBody = (o: object = {}) => ({
  lcNo: 'HBL/LC/0001', bankName: 'HBL', vendorId: ids.usdVendor, currency: 'USD', lcAmount: '1000', issueDate: PO_DATE, expiryDate: '2027-02-01', ...o,
});
const advice = (lcId: string, o: object) => act('acct', `/purch/lcs/${lcId}/postings`, { postingDate: GRN_DATE, reference: `ADV-${++keyNo}`, ...o });

describe('letters of credit (owner 2026-12-04, PRC-05)', () => {
  it('margin, charges, retirement post their journals; a payment through the LC settles the clearing; the LC then closes', async () => {
    const { poId, grnId, grnLineId } = await received('10', '100', { vendorId: ids.usdVendor, currency: 'USD' });
    const other = await received('1', '100', { vendorId: ids.usdVendor, currency: 'USD' });

    // Recording: the Accountant; an import LC of the PO's vendor and currency.
    expect((await call('ap', 'post', '/purch/lcs', lcBody())).status).toBe(403);
    const pkr = await call('acct', 'post', '/purch/lcs', lcBody({ currency: 'PKR' }));
    expect([pkr.status, pkr.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    const wrongPo = await call('acct', 'post', '/purch/lcs', lcBody({ vendorId: ids.vendor, poId }));
    expect([wrongPo.status, wrongPo.body.error.code]).toEqual([422, 'LC_MISMATCH']);
    const lc = await call('acct', 'post', '/purch/lcs', lcBody({ poId }));
    expect([lc.status, lc.body.status, lc.body.docNo, lc.body.poId]).toEqual([201, 'DRAFT', expect.stringMatching(/^LOC-2627-\d{5}$/), poId]);
    const early = await advice(lc.body.id, { kind: 'MARGIN_DEPOSIT', amount: '100000' });
    expect([early.status, early.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
    expect((await act('acct', `/purch/lcs/${lc.body.id}/open`)).body.status).toBe('OPEN');

    // Margin deposit and bank charges.
    const dep = await advice(lc.body.id, { kind: 'MARGIN_DEPOSIT', amount: '100000' });
    expect([dep.status, dep.body.marginBalance]).toEqual([201, '100000.00']);
    expect((await advice(lc.body.id, { kind: 'BANK_CHARGE', amount: '5000' })).body.bankCharges).toBe('5000.00');
    expect(await journalOf('LC', lc.body.id)).toEqual([
      { code: '1120', dr: '0.00', cr: '105000.00', vendor: null },
      { code: '1250', dr: '100000.00', cr: '0.00', vendor: null },
      { code: '6500', dr: '5000.00', cr: '0.00', vendor: null },
    ]);
    const refund = await advice(lc.body.id, { kind: 'MARGIN_REFUND', amount: '100000.01' });
    expect([refund.status, refund.body.error.code]).toEqual([422, 'LC_MARGIN_INSUFFICIENT']);
    const future = await advice(lc.body.id, { kind: 'BANK_CHARGE', amount: '1', postingDate: '2027-01-01' });
    expect(future.body.error.code).toBe('VALIDATION_FAILED');
    const marginOnCharge = await advice(lc.body.id, { kind: 'BANK_CHARGE', amount: '10', marginApplied: '5' });
    expect(marginOnCharge.body.error.code).toBe('VALIDATION_FAILED');

    // Retirement: the bank pays 1,000 USD = PKR 285,000, 100,000 of it from the margin.
    const ret = await advice(lc.body.id, { kind: 'RETIREMENT', postingDate: PAY_DATE, amount: '285000', marginApplied: '100000', foreignAmount: '1000' });
    expect(ret.body).toMatchObject({ marginBalance: '0.00', retired: '285000.00', retiredForeign: '1000.00', unsettled: '285000.00' });
    const retirement = ret.body.postings.find((p: { kind: string }) => p.kind === 'RETIREMENT');
    expect(retirement.journalDocNo).toMatch(/^SJ-/);
    const tooMuch = await advice(lc.body.id, { kind: 'RETIREMENT', postingDate: PAY_DATE, amount: '285', foreignAmount: '1' });
    expect([tooMuch.status, tooMuch.body.error.code]).toEqual([422, 'LC_AMOUNT_EXCEEDED']);
    const notSettled = await act('acct', `/purch/lcs/${lc.body.id}/close`);
    expect([notSettled.status, notSettled.body.error.code]).toEqual([422, 'LC_NOT_SETTLED']);

    // The vendor's invoice (1,000 USD at 282 = PKR 282,000) is paid through the LC: never beyond what was retired.
    const inv = await call('acct', 'post', '/purch/vendor-invoices', {
      invoiceType: 'GOODS', poId, vendorInvoiceNo: 'CN-INV-1', invoiceDate: INV_DATE, lines: [{ grnLineId, qty: '10', unitPrice: '100' }],
    });
    expect((await act('acct', `/purch/vendor-invoices/${inv.body.id}/post`)).body.status).toBe('POSTED');
    const payBody = (pkrPaid: string, lcId: string) => ({
      vendorId: ids.usdVendor, paymentDate: PAY_DATE, pkrPaid, reference: 'LC-RET', lcId, allocations: [{ invoiceId: inv.body.id, amount: '1000' }],
    });
    const otherLc = await call('acct', 'post', '/purch/lcs', lcBody({ lcNo: 'HBL/LC/0002', vendorId: ids.vendor, currency: 'EUR' }));
    const mismatch = await call('ap', 'post', '/purch/vendor-payments', payBody('285000', otherLc.body.id));
    expect([mismatch.status, mismatch.body.error.code]).toEqual([422, 'LC_MISMATCH']);
    const over = await call('ap', 'post', '/purch/vendor-payments', payBody('285000.50', lc.body.id));
    expect(over.body).toMatchObject({ status: 'DRAFT', lcId: lc.body.id, lcDocNo: lc.body.docNo });
    await call('ap', 'post', `/purch/vendor-payments/${over.body.id}/submit`);
    expect((await approvePayment(over.body.id)).status).toBe(200);
    const refused = await act('ap', `/purch/vendor-payments/${over.body.id}/post`);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'LC_RETIREMENT_EXCEEDED']);
    expect((await act('ap', `/purch/vendor-payments/${over.body.id}/cancel`, { reason: 'Wrong PKR amount' })).body.status).toBe('CANCELLED');

    const pay = await call('ap', 'post', '/purch/vendor-payments', payBody('285000', lc.body.id));
    await call('ap', 'post', `/purch/vendor-payments/${pay.body.id}/submit`);
    expect((await approvePayment(pay.body.id)).status).toBe(200);
    expect((await act('ap', `/purch/vendor-payments/${pay.body.id}/post`)).body).toMatchObject({ status: 'POSTED', carryingPkr: '282000.00', exchangeDiffPkr: '3000.00' });
    expect(await journalOf('VENDOR_PAYMENT', pay.body.id)).toEqual([
      { code: '1260', dr: '0.00', cr: '285000.00', vendor: ids.usdVendor },
      { code: '2110', dr: '282000.00', cr: '0.00', vendor: ids.usdVendor },
      { code: '6300', dr: '3000.00', cr: '0.00', vendor: null },
    ]);
    expect(await accountBalance('1260')).toBe('0.00');
    expect((await call('acct', 'get', `/purch/lcs/${lc.body.id}`)).body).toMatchObject({ settled: '285000.00', unsettled: '0.00' });

    // A settled retirement is not reversed; a bank charge is, by the Finance Manager with an e-signature.
    const settledRev = await act('fm', `/purch/lcs/${lc.body.id}/postings/${retirement.id}/reverse`, sign('REVERSED', 'Wrong advice'));
    expect([settledRev.status, settledRev.body.error.code]).toEqual([422, 'LC_RETIREMENT_EXCEEDED']);
    const charge = (await call('acct', 'get', `/purch/lcs/${lc.body.id}`)).body.postings.find((p: { kind: string }) => p.kind === 'BANK_CHARGE');
    expect((await act('acct', `/purch/lcs/${lc.body.id}/postings/${charge.id}/reverse`, sign('REVERSED', 'Charged twice'))).status).toBe(403);
    const rev = await act('fm', `/purch/lcs/${lc.body.id}/postings/${charge.id}/reverse`, sign('REVERSED', 'Charged twice'));
    expect(rev.status).toBe(200);
    expect(rev.body).toMatchObject({ bankCharges: '0.00' });
    expect(rev.body.postings.find((p: { id: string }) => p.id === charge.id)).toMatchObject({ status: 'REVERSED', reversalReason: 'Charged twice' });
    expect(await accountBalance('6500')).toBe('0.00');

    // A landed cost names the LC; the LC's PO must be the GRN's.
    const freight = await call('buyer', 'post', '/purch/landed-costs', { grnId, chargeTypeId: types.FREIGHT, chargeDate: PAY_DATE, amount: '1000', lcId: lc.body.id });
    expect([freight.status, freight.body.lcDocNo]).toEqual([201, lc.body.docNo]);
    const otherGrn = await call('buyer', 'post', '/purch/landed-costs', { grnId: other.grnId, chargeTypeId: types.FREIGHT, chargeDate: PAY_DATE, amount: '10', lcId: lc.body.id });
    expect([otherGrn.status, otherGrn.body.error.code]).toEqual([422, 'LC_MISMATCH']);

    // Settled and no margin left: it closes and never moves again.
    expect((await act('acct', `/purch/lcs/${lc.body.id}/close`)).body.status).toBe('CLOSED');
    const after = await advice(lc.body.id, { kind: 'BANK_CHARGE', amount: '1' });
    expect([after.status, after.body.error.code]).toEqual([409, 'RECORD_LOCKED']);
  });

  it('DB: a posting never changes, needs an OPEN LC and its own journal; the margin never goes below zero', async () => {
    const lc = await call('acct', 'post', '/purch/lcs', lcBody({ lcNo: 'MCB/LC/9' }));
    await act('acct', `/purch/lcs/${lc.body.id}/open`);
    const dep = await advice(lc.body.id, { kind: 'MARGIN_DEPOSIT', amount: '500' });
    const p = dep.body.postings[0];
    await expect(raw(`UPDATE purch.lc_postings SET amount = 1 WHERE id = $1`, [p.id], users.acct)).rejects.toThrow(/RECORD_LOCKED/);
    await expect(
      raw(`INSERT INTO purch.lc_postings (lc_id, kind, posting_date, amount, reference, journal_id, status) VALUES ($1, 'MARGIN_REFUND', $2, 500, 'X', $3, 'POSTED')`,
        [lc.body.id, GRN_DATE, p.journalId], users.acct),
    ).rejects.toThrow(/VALIDATION_FAILED/);
    await expect(raw(`UPDATE purch.letters_of_credit SET lc_amount = 1 WHERE id = $1`, [lc.body.id], users.acct)).rejects.toThrow(/RECORD_LOCKED/);
    const m = await client.query<{ b: string }>(`SELECT purch.lc_margin_balance($1)::text AS b`, [lc.body.id]);
    expect(m.rows[0]!.b).toBe('500.00');
    const cancelled = await act('acct', `/purch/lcs/${lc.body.id}/cancel`, { reason: 'Opened in error' });
    expect([cancelled.status, cancelled.body.error.code]).toEqual([409, 'INVALID_TRANSITION']);
  });
});
