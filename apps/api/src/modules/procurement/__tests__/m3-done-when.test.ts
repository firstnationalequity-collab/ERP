import { orderAgainstRequisition } from '../../../test/purchase-order-fixtures';
// M3 close-out (task 6): the build-plan Done-when, end to end through the HTTP endpoints.
//   PO (import, USD) → approve → GRN of a GMP material (approved source; lot in QUARANTINE) with landed costs (duty and
//   freight capitalised; import sales tax and income tax to input / advance tax) → GOODS invoice at the invoice-date
//   rate (price and rate differences) → CHARGES invoices (customs, forwarder) → payments (foreign with an exchange
//   difference; customs; forwarder with WHT). Every journal line is checked against architecture §6: each event's
//   account roles, mapped to accounts by the posting rules, with the amounts, dates and vendor; after each step the
//   inventory GL equals the stock ledger (owner 2026-11-18). Then: a non-AVL vendor PO is refused, and the M3
//   segregation rules (PO creator ≠ approver ≠ GRN receiver; payment creator ≠ approver) are swept in one place.
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { Decimal } from 'decimal.js';
import type { AccountDto, AccountRole, PostingEvent, FinanceReportResult, ManagementDashboard, TraceGraph, NumberMatch, VendorInvoiceDto } from '@albert/shared';
import { createApp } from '../../../app';
import { databaseUrl } from '../../../config/env';
import { runSeed } from '../../../db/seed/run';
import { companyToday } from '../../../core/dates';
import { createTestUser, TEST_PASSWORD } from '../../../test/factories';
import { createGrnThroughGate } from '../../../test/gate-pass-fixtures';

import { arCustomer, arDelivery, arGet, arGetPdf, arPost, arProductFixture, arSign, assertArOk, postArFixtureInvoice } from '../../../test/ar-delivery-fixtures';
import { mappedCategorySql } from '../../../test/inventory-accounts';

const app = createApp();
const client = new pg.Client({ connectionString: databaseUrl });
const tokens: Record<string, string> = {};
const users: Record<string, string> = {};
const ids: Record<string, string> = {};
const types: Record<string, string> = {};

const PO_DATE = '2026-11-02';
const GRN_DATE = '2026-11-04';
const INV_DATE = '2026-11-06';
const PAY_DATE = '2026-11-10';
const TODAY = companyToday();
let keyNo = 0;

function call(who: string, method: 'get' | 'post' | 'patch', url: string, body?: object) {
  const r = request(app)[method](`/api/v1${url}`).set('Authorization', `Bearer ${tokens[who]}`);
  return body ? r.send(body) : r;
}
const act = (who: string, url: string, body?: object) => call(who, 'post', url, body).set('Idempotency-Key', `m3-e2e-${++keyNo}`);
const sign = (meaning: 'APPROVED' | 'REVERSED', reason = 'Checked against the documents') => ({ signature: { password: TEST_PASSWORD, meaning, reason } });

it('records approved available stock and unreceived quantities on approved POs when raising a requisition', async () => {
  const sku = await item('E2E-PR-STOCK', 'SPARE');
  const po = await orderAgainstRequisition(app, tokens['buyer']!, { poDate: PO_DATE, vendorId: ids.local, poType: 'LOCAL', currency: 'PKR',
    lines: [{ itemId: sku, qty: '10', unitPrice: '500' }] });
  expect(po.status).toBe(201);
  expect((await call('buyer', 'post', `/purch/pos/${po.body.id}/submit`)).status).toBe(200);
  expect((await approve('pm', 'purch.purchase_orders', po.body.id)).status).toBe(200);
  const grn = await createGrnThroughGate(app, tokens['store']!, { poId: po.body.id, grnDate: GRN_DATE, locationId: ids.loc,
    lines: [{ poLineId: po.body.lines[0].id, qty: '3', manufacturer: 'Spares Co' }] });
  expect(grn.status).toBe(201);
  expect((await act('store', `/purch/grns/${grn.body.id}/post`)).status).toBe(200);
  const expected = { itemId: sku, approvedStockQty: '3.0000', openPoQty: '7.0000' };
  expect((await call('buyer', 'get', `/purch/prs/quantities?items=${sku}`)).body).toEqual([expected]);
  const pr = await call('buyer', 'post', '/purch/prs', { prDate: PO_DATE, department: 'Warehouse', lines: [{ itemId: sku, qty: '4' }] });
  expect(pr.status).toBe(201);
  expect(pr.body.lines).toEqual([expect.objectContaining(expected)]);
});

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

/** A vendor set up in DRAFT by the Purchase Officer and activated by the Purchase Manager. */
async function vendor(code: string, o: { usd?: boolean; wht?: string; isFiler?: boolean } = {}): Promise<string> {
  const id = await inTx(users.buyer!, async () => {
    const v = await one(
      `INSERT INTO master.vendors (code, name, ntn, is_foreign, country, currency, payment_terms_days, wht_tax_code_id, is_filer, filer_checked_on, status)
       VALUES ($1, $1, $2, $3, $4, $5, 30, $6, $7, $8, 'DRAFT') RETURNING id`,
      [code, o.usd ? null : '1234567', o.usd ?? false, o.usd ? 'CN' : 'PK', o.usd ? 'USD' : 'PKR', o.wht ?? null, o.isFiler ?? null, o.isFiler === undefined ? null : TODAY],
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

/** An item in DRAFT (Warehouse Manager), activated by QA (GMP material) or the Purchase Manager (spare). */
async function item(code: string, type: 'API' | 'SPARE'): Promise<string> {
  const id = await inTx(users.wm!, async () => {
    const i = await one(`INSERT INTO master.items (code, name, type, category_id, base_uom_id, status) VALUES ($1, $1, $2, $3, $4, 'DRAFT') RETURNING id`, [
      code, type, ids.category, ids.uom,
    ]);
    await history('master.items', i, null, 'DRAFT', users.wm!);
    return i;
  });
  const activator = type === 'SPARE' ? users.pm! : users.qa!;
  await inTx(activator, async () => {
    await history('master.items', id, 'DRAFT', 'ACTIVE', activator);
    await client.query(`UPDATE master.items SET status = 'ACTIVE' WHERE id = $1`, [id]);
  });
  return id;
}

/** Approved source (AVL): proposed by the Purchase Officer, approved by QA. */
async function approvedSource(vendorId: string, itemId: string): Promise<string> {
  const id = await inTx(users.buyer!, async () => {
    const s = await one(
      `INSERT INTO master.approved_sources (vendor_id, item_id, manufacturer, manufacturing_site, status) VALUES ($1, $2, 'Hebei Pharma', 'Site A', 'PENDING') RETURNING id`,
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

async function approvalOf(table: string, docId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(`SELECT id FROM core.approvals WHERE doc_table = $1 AND doc_id = $2 ORDER BY id DESC LIMIT 1`, [table, docId]);
  return rows[0]!.id;
}
const approve = async (who: string, table: string, docId: string) => call(who, 'post', `/core/approvals/${await approvalOf(table, docId)}/approve`, sign('APPROVED'));
/** A vendor payment: CFO → Director → Managing Director (core enhancement 3); stops at the first refusal. */
async function approvePayment(docId: string) {
  let res!: request.Response;
  for (const who of ['cfo', 'dir', 'md']) {
    res = await approve(who, 'purch.vendor_payments', docId);
    if (res.status !== 200) break;
  }
  return res;
}

// ---------------------------------------------------------------- §6 checks

/** The account a posting rule gives an event's role (default rule: the test's categories have no rule of their own). */
async function accountOf(event: PostingEvent, role: AccountRole): Promise<string> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT a.code FROM fin.posting_rules pr JOIN fin.accounts a ON a.id = pr.account_id
      WHERE pr.event = $1 AND pr.account_role = $2 AND pr.item_category_id IS NULL AND pr.is_active`,
    [event, role],
  );
  expect(rows, `posting rule ${event} / ${role}`).toHaveLength(1);
  return rows[0]!.code;
}

type Expected = [role: AccountRole, debit: string, credit: string, vendorId?: string];
/**
 * The journal(s) of one source document for one event: exactly the given role lines (architecture §6), each on the
 * account its posting rule names, on the document's date, balanced, with the vendor on the AP / clearing lines named.
 */
async function expectJournal(sourceType: string, sourceId: string, event: PostingEvent, date: string, expected: Expected[]) {
  const { rows } = await client.query<{ code: string; dr: string; cr: string; vendor: string | null; entry_date: string; status: string }>(
    `SELECT a.code, jl.debit::text AS dr, jl.credit::text AS cr, jl.vendor_id AS vendor, je.entry_date::text AS entry_date, je.status
       FROM fin.journal_lines jl JOIN fin.journal_entries je ON je.id = jl.entry_id JOIN fin.accounts a ON a.id = jl.account_id
      WHERE je.source_type = $1 AND je.source_id = $2 AND je.event = $3 AND je.reversal_of IS NULL
      ORDER BY a.code, jl.debit DESC`,
    [sourceType, sourceId, event],
  );
  const want = await Promise.all(
    expected.map(async ([role, dr, cr, vendorId]) => ({ code: await accountOf(event, role), dr, cr, vendor: vendorId ?? null, entry_date: date, status: 'POSTED' })),
  );
  want.sort((a, b) => a.code.localeCompare(b.code) || Number(b.dr) - Number(a.dr));
  expect(rows, `${event} journal of ${sourceType} ${sourceId}`).toEqual(want);
  const dr = rows.reduce((s, r) => s.plus(r.dr), new Decimal(0));
  const cr = rows.reduce((s, r) => s.plus(r.cr), new Decimal(0));
  expect(dr.toFixed(2)).toBe(cr.toFixed(2));
}

/** Owner 2026-11-18: the inventory GL balance equals the sum of the own-stock ledger values, after every posting. */
async function glEqualsLedger(): Promise<void> {
  const { rows: gl } = await client.query<{ v: string }>(
    `SELECT COALESCE(sum(l.debit - l.credit), 0)::text AS v FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id
      WHERE e.status IN ('POSTED', 'REVERSED') AND fin.is_inventory_account(e.company_id, l.account_id)`,
  );
  const { rows: led } = await client.query<{ v: string }>(
    `SELECT COALESCE(sum(m.value), 0)::text AS v FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id WHERE l.owner_type = 'OWN'`,
  );
  expect(new Decimal(gl[0]!.v).toFixed(2)).toBe(new Decimal(led[0]!.v).toFixed(2));
}

/** What the GL holds on an account for a set of source documents (credit − debit). */
async function netOn(event: PostingEvent | null, role: AccountRole, sources: [string, string][]): Promise<string> {
  const code = await accountOf(event ?? 'VENDOR_INVOICE', role);
  const { rows } = await client.query<{ v: string }>(
    `SELECT coalesce(sum(jl.credit - jl.debit), 0)::text AS v FROM fin.journal_lines jl JOIN fin.journal_entries je ON je.id = jl.entry_id
       JOIN fin.accounts a ON a.id = jl.account_id
      WHERE a.code = $1 AND je.status IN ('POSTED', 'REVERSED') AND (je.source_type || ':' || je.source_id) = ANY($2::text[])`,
    [code, sources.map(([t, i]) => `${t}:${i}`)],
  );
  return new Decimal(rows[0]!.v).toFixed(2);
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
    ['qa', ['QA_MANAGER']],
    ['acct', ['ACCOUNTANT']],
    ['ap', ['AP_OFFICER']],
    // Segregation sweep: one person holding two roles of the chain.
    ['buyerpm', ['PURCHASE_OFFICER', 'PURCHASE_MANAGER']],
    ['buyerstore', ['PURCHASE_OFFICER', 'STOREKEEPER']],
    ['pmstore', ['PURCHASE_MANAGER', 'STOREKEEPER']],
    ['apcfo', ['AP_OFFICER', 'CFO']],
    ['cfo', ['CFO']],
    ['dir', ['DIRECTOR']],
    ['md', ['MANAGING_DIRECTOR']],
  ] as const) {
    users[name] = await createTestUser({ username: `e2e_${name}`, roleCodes: [...roles] });
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: `e2e_${name}`, password: TEST_PASSWORD });
    tokens[name] = res.body.accessToken as string;
  }
  await inTx('1', async () => {
    ids.uom = await one(`INSERT INTO master.uoms (code, name) VALUES ('KG', 'Kilogram') RETURNING id`);
    ids.category = await one(mappedCategorySql('API', 'Active ingredients'));
    const wh = await one(`INSERT INTO master.warehouses (code, name) VALUES ('MAIN', 'Main store') RETURNING id`);
    ids.loc = await one(`INSERT INTO master.locations (warehouse_id, code, name) VALUES ($1, 'QUAR', 'Quarantine bay') RETURNING id`, [wh]);
  });
  // Fiscal periods: FY 2026-27 is seeded by the test setup (test/clock.ts).
  for (const [date, rate] of [
    [PO_DATE, '279.500000'],
    [GRN_DATE, '280.000000'],
    [INV_DATE, '282.000000'],
    [PAY_DATE, '285.000000'],
  ]) {
    expect((await call('fm', 'post', '/fin/exchange-rates', { currency: 'USD', rateDate: date, rate, source: 'SBP' })).status).toBe(200);
  }
  // Finance's WHT code for the forwarder: 4% filer / 8% non-filer, excluding sales tax, rates and base confirmed.
  const wht = await call('fm', 'post', '/master/tax-codes', {
    code: 'WHT-E2E', name: 'WHT services', kind: 'WITHHOLDING', rate: '4', nonFilerRate: '8', whtBase: 'EXCL_SALES_TAX', isPlaceholder: true,
  });
  expect(wht.status).toBe(201);
  expect((await call('fm', 'patch', `/master/tax-codes/${wht.body.id}`, { isPlaceholder: false })).status).toBe(200);
  expect((await call('fm', 'patch', `/master/tax-codes/${wht.body.id}`, { whtBaseConfirmed: true })).status).toBe(200);

  ids.supplier = await vendor('E2E-CN', { usd: true });
  ids.other = await vendor('E2E-OTHER', { usd: true });
  ids.customs = await vendor('E2E-CUSTOMS');
  ids.forwarder = await vendor('E2E-FWD', { wht: wht.body.id, isFiler: true });
  ids.local = await vendor('E2E-LOCAL');
  ids.api = await item('E2E-API', 'API');
  ids.spare = await item('E2E-SP', 'SPARE');
  ids.source = await approvedSource(ids.supplier, ids.api);
  for (const t of (await call('buyer', 'get', '/purch/landed-cost-types')).body as { id: string; code: string }[]) types[t.code] = t.id;
});

afterAll(async () => {
  await client.end();
});

describe('M3 Done-when: PO → GRN → landed cost → invoice → payment posts the GL exactly as architecture §6', () => {
  it('posts every journal of the chain on its document date, with the roles §6 gives each event, and the GL equals the ledger', async () => {
    // ---- PO: import, USD 1,000 (100 kg × 10.00), PKR 279,500.00 at the PO-date rate; Purchase Manager band.
    const po = await orderAgainstRequisition(app, tokens['buyer']!, {
      poDate: PO_DATE, vendorId: ids.supplier, poType: 'IMPORT', currency: 'USD', incoterm: 'CIF', deliveryDate: GRN_DATE,
      lines: [{ itemId: ids.api, qty: '100', unitPrice: '10' }],
    });
    expect([po.status, po.body.error]).toEqual([201, undefined]);
    expect((await call('buyer', 'post', `/purch/pos/${po.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
    expect((await approve('pm', 'purch.purchase_orders', po.body.id)).status).toBe(200);
    expect((await call('buyer', 'get', `/purch/pos/${po.body.id}`)).body.status).toBe('APPROVED');
    const poLineId = po.body.lines[0].id as string;

    // ---- GRN with the charges known at receipt.
    const grn = await createGrnThroughGate(app, tokens['store']!, {
      poId: po.body.id,
      grnDate: GRN_DATE,
      locationId: ids.loc,
      lines: [{ poLineId, qty: '100', approvedSourceId: ids.source, mfrBatchNo: 'HB-2611', mfgDate: '2026-06-01', expiryDate: '2028-05-31', retestDate: '2027-05-31' }],
    });
    expect([grn.status, grn.body.error]).toEqual([201, undefined]);
    const charge = async (code: string, amount: string, vendorId: string, extra: object = {}) => {
      const res = await call('buyer', 'post', '/purch/landed-costs', { grnId: grn.body.id, chargeTypeId: types[code], chargeDate: GRN_DATE, amount, vendorId, ...extra });
      expect([res.status, res.body.error]).toEqual([201, undefined]);
      return res.body.id as string;
    };
    const cd = await charge('CD', '20000', ids.customs!, { basis: 'GD_AMOUNTS', inputs: [{ poLineId, gdAmount: '20000' }], reference: 'GD-E2E-1' });
    const st = await charge('IMPORT_ST', '51000', ids.customs!, { reference: 'GD-E2E-1' });
    const itx = await charge('IMPORT_IT', '5600', ids.customs!, { reference: 'GD-E2E-1' });
    const fr = await charge('FREIGHT', '14000', ids.forwarder!);
    const posted = await act('store', `/purch/grns/${grn.body.id}/post`);
    expect([posted.status, posted.body.error]).toEqual([200, undefined]);
    expect(posted.body.landedCosts.map((c: { status: string }) => c.status)).toEqual(['POSTED', 'POSTED', 'POSTED', 'POSTED']);
    expect((await call('buyer', 'get', `/purch/pos/${po.body.id}`)).body.status).toBe('RECEIVED');

    // The lot: QUARANTINE (QC required), at full cost: 100 × 10 × 280 + duty 20,000 + freight 14,000 = 314,000.00.
    const lotId = posted.body.lines[0].lotId as string;
    const { rows: lot } = await client.query(
      `SELECT l.status, l.unit_cost::text AS unit_cost, sum(m.qty)::text AS qty, sum(m.value)::text AS value
         FROM inv.lots l JOIN inv.stock_movements m ON m.lot_id = l.id WHERE l.id = $1 GROUP BY l.status, l.unit_cost`,
      [lotId],
    );
    expect(lot[0]).toEqual({ status: 'QUARANTINE', unit_cost: '3140.000000', qty: '100.0000', value: '314000.00' });
    const { rows: sample } = await client.query(`SELECT status FROM qc.sample_requests WHERE lot_id = $1`, [lotId]);
    expect(sample).toEqual([{ status: 'OPEN' }]);

    // §6 "GRN posted": Dr Inventory / Cr GRNI, at the GRN-date rate.
    await expectJournal('GRN', grn.body.id, 'GRN_RECEIPT', GRN_DATE, [
      ['INVENTORY', '280000.00', '0.00'],
      ['GRNI', '0.00', '280000.00', ids.supplier],
    ]);
    // §6 "Landed cost added": capitalised duty and freight, Dr Inventory / Cr landed-cost clearing (the vendor billing it).
    await expectJournal('LANDED_COST', cd, 'LANDED_COST', GRN_DATE, [
      ['INVENTORY', '20000.00', '0.00'],
      ['LANDED_COST_CLEARING', '0.00', '20000.00', ids.customs],
    ]);
    await expectJournal('LANDED_COST', fr, 'LANDED_COST', GRN_DATE, [
      ['INVENTORY', '14000.00', '0.00'],
      ['LANDED_COST_CLEARING', '0.00', '14000.00', ids.forwarder],
    ]);
    // §6 "Import taxes": Dr input sales tax / advance income tax / Cr landed-cost clearing.
    await expectJournal('LANDED_COST', st, 'IMPORT_TAX', GRN_DATE, [
      ['INPUT_TAX', '51000.00', '0.00'],
      ['LANDED_COST_CLEARING', '0.00', '51000.00', ids.customs],
    ]);
    await expectJournal('LANDED_COST', itx, 'IMPORT_TAX', GRN_DATE, [
      ['ADVANCE_TAX', '5600.00', '0.00'],
      ['LANDED_COST_CLEARING', '0.00', '5600.00', ids.customs],
    ]);
    await glEqualsLedger();

    // ---- GOODS invoice: 100 × 10.10 USD at the invoice-date rate 282 = 284,820.00 (within the 2% price tolerance).
    const billable = await call('acct', 'get', `/purch/vendor-invoices/billable?poId=${po.body.id}`);
    const grnLineId = billable.body.goods[0].grnLineId as string;
    const inv = await call('acct', 'post', '/purch/vendor-invoices', {
      invoiceType: 'GOODS', poId: po.body.id, vendorInvoiceNo: 'HB-INV-1', invoiceDate: INV_DATE, lines: [{ grnLineId, qty: '100', unitPrice: '10.10' }],
    });
    expect(inv.body).toMatchObject({ currency: 'USD', exchangeRate: '282.000000', totalAmount: '1010.00', totalPkr: '284820.00' });
    const invPosted = await act('acct', `/purch/vendor-invoices/${inv.body.id}/post`);
    expect(invPosted.body.status).toBe('POSTED');
    // IAS 21 split (owner Q4): GRNI off at its receipt value; (10.10 − 10.00) × 100 × 282 = 2,820 price variance;
    // 100 × 10 × (282 − 280) = 2,000 exchange loss.
    expect(invPosted.body.lines[0]).toMatchObject({ clearedPkr: '280000.00', priceVariancePkr: '2820.00', exchangeDiffPkr: '2000.00' });
    await expectJournal('VENDOR_INVOICE', inv.body.id, 'VENDOR_INVOICE', INV_DATE, [
      ['GRNI', '280000.00', '0.00'],
      ['PRICE_VARIANCE', '2820.00', '0.00'],
      ['EXCHANGE_DIFFERENCE', '2000.00', '0.00'],
      ['ACCOUNTS_PAYABLE', '0.00', '284820.00', ids.supplier],
    ]);
    expect((await call('buyer', 'get', `/purch/pos/${po.body.id}`)).body.status).toBe('CLOSED');

    // ---- CHARGES invoices (owner Q3): customs bills duty and import taxes; the forwarder bills freight.
    const charges = async (vendorId: string, no: string, lines: { landedCostId: string; amount: string }[]) => {
      const draft = await call('acct', 'post', '/purch/vendor-invoices', { invoiceType: 'CHARGES', vendorId, vendorInvoiceNo: no, invoiceDate: INV_DATE, lines });
      expect([draft.status, draft.body.error]).toEqual([201, undefined]);
      expect((await act('acct', `/purch/vendor-invoices/${draft.body.id}/post`)).body.status).toBe('POSTED');
      return draft.body.id as string;
    };
    const customsInv = await charges(ids.customs!, 'PSID-E2E', [
      { landedCostId: cd, amount: '20000' },
      { landedCostId: st, amount: '51000' },
      { landedCostId: itx, amount: '5600' },
    ]);
    const fwdInv = await charges(ids.forwarder!, 'FWD-E2E', [{ landedCostId: fr, amount: '14000' }]);
    await expectJournal('VENDOR_INVOICE', customsInv, 'VENDOR_INVOICE', INV_DATE, [
      ['LANDED_COST_CLEARING', '76600.00', '0.00', ids.customs],
      ['ACCOUNTS_PAYABLE', '0.00', '76600.00', ids.customs],
    ]);
    await expectJournal('VENDOR_INVOICE', fwdInv, 'VENDOR_INVOICE', INV_DATE, [
      ['LANDED_COST_CLEARING', '14000.00', '0.00', ids.forwarder],
      ['ACCOUNTS_PAYABLE', '0.00', '14000.00', ids.forwarder],
    ]);
    await glEqualsLedger();

    // ---- Payments: drafted by the AP Officer, approved by the Finance Manager (matrix VENDOR_PAYMENT), posted.
    const pay = async (vendorId: string, invoiceId: string, amount: string, extra: object) => {
      const draft = await call('ap', 'post', '/purch/vendor-payments', { vendorId, paymentDate: PAY_DATE, allocations: [{ invoiceId, amount }], ...extra });
      expect([draft.status, draft.body.error]).toEqual([201, undefined]);
      expect((await call('ap', 'post', `/purch/vendor-payments/${draft.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
      expect((await approvePayment(draft.body.id)).status).toBe(200);
      const done = await act('ap', `/purch/vendor-payments/${draft.body.id}/post`);
      expect([done.status, done.body.error, done.body.status]).toEqual([200, undefined, 'POSTED']);
      return done.body as { id: string; carryingPkr: string; exchangeDiffPkr: string; whtAmount: string; netPaid: string };
    };
    // Foreign: 1,010 USD settled with PKR 287,850.00 (at 285); AP off at its carrying 284,820.00; 3,030.00 exchange loss.
    const p1 = await pay(ids.supplier!, inv.body.id, '1010', { pkrPaid: '287850', reference: 'TT-E2E-1' });
    expect(p1).toMatchObject({ carryingPkr: '284820.00', exchangeDiffPkr: '3030.00', whtAmount: '0.00' });
    await expectJournal('VENDOR_PAYMENT', p1.id, 'VENDOR_PAYMENT', PAY_DATE, [
      ['ACCOUNTS_PAYABLE', '284820.00', '0.00', ids.supplier],
      ['EXCHANGE_DIFFERENCE', '3030.00', '0.00'],
      ['BANK', '0.00', '287850.00'],
    ]);
    // Customs: no WHT section, no WHT.
    const p2 = await pay(ids.customs!, customsInv, '76600', { reference: 'PSID-PAY-E2E' });
    await expectJournal('VENDOR_PAYMENT', p2.id, 'VENDOR_PAYMENT', PAY_DATE, [
      ['ACCOUNTS_PAYABLE', '76600.00', '0.00', ids.customs],
      ['BANK', '0.00', '76600.00'],
    ]);
    // Forwarder: filer, 4% WHT on 14,000.00 = 560.00; bank 13,440.00 (§6 "Vendor payment": Cr bank net + WHT payable).
    const p3 = await pay(ids.forwarder!, fwdInv, '14000', { reference: 'CHQ-E2E-3' });
    expect(p3).toMatchObject({ whtAmount: '560.00', netPaid: '13440.00' });
    await expectJournal('VENDOR_PAYMENT', p3.id, 'VENDOR_PAYMENT', PAY_DATE, [
      ['ACCOUNTS_PAYABLE', '14000.00', '0.00', ids.forwarder],
      ['BANK', '0.00', '13440.00'],
      ['WHT_PAYABLE', '0.00', '560.00', ids.forwarder],
    ]);
    await glEqualsLedger();

    // ---- The chain closes: GRNI and landed-cost clearing net to zero; every vendor is settled; nothing is open.
    const docs: [string, string][] = [
      ['GRN', grn.body.id], ['LANDED_COST', cd], ['LANDED_COST', st], ['LANDED_COST', itx], ['LANDED_COST', fr],
      ['VENDOR_INVOICE', inv.body.id], ['VENDOR_INVOICE', customsInv], ['VENDOR_INVOICE', fwdInv],
      ['VENDOR_PAYMENT', p1.id], ['VENDOR_PAYMENT', p2.id], ['VENDOR_PAYMENT', p3.id],
    ];
    expect(await netOn('GRN_RECEIPT', 'GRNI', docs)).toBe('0.00');
    expect(await netOn('VENDOR_INVOICE', 'LANDED_COST_CLEARING', docs)).toBe('0.00');
    expect(await netOn('VENDOR_INVOICE', 'ACCOUNTS_PAYABLE', docs)).toBe('0.00');
    for (const v of [ids.supplier, ids.customs, ids.forwarder]) {
      expect((await call('acct', 'get', `/purch/vendors/${v}/ledger`)).body.closing).toBe('0.00');
      expect((await call('acct', 'get', `/purch/ap-ageing?vendorId=${v}`)).body.vendors).toEqual([]);
    }
    // Totals the owner can tie out: inventory 314,000; input tax 51,000; advance tax 5,600; WHT 560; exchange loss
    // 5,030; price variance 2,820; bank 377,890 paid out (287,850 + 76,600 + 13,440).
    expect(await netOn('GRN_RECEIPT', 'INVENTORY', docs)).toBe('-314000.00');
    expect(await netOn('IMPORT_TAX', 'INPUT_TAX', docs)).toBe('-51000.00');
    expect(await netOn('IMPORT_TAX', 'ADVANCE_TAX', docs)).toBe('-5600.00');
    expect(await netOn('VENDOR_PAYMENT', 'WHT_PAYABLE', docs)).toBe('560.00');
    expect(await netOn('VENDOR_PAYMENT', 'EXCHANGE_DIFFERENCE', docs)).toBe('-5030.00');
    expect(await netOn('VENDOR_INVOICE', 'PRICE_VARIANCE', docs)).toBe('-2820.00');
    expect(await netOn('VENDOR_PAYMENT', 'BANK', docs)).toBe('377890.00');
    const window = `?from=${PO_DATE}&to=${PAY_DATE}`;
    const lead = await call('buyer', 'get', `/department-reports/requisition-lead-time${window}`);
    expect([lead.status, lead.body.error]).toEqual([200, undefined]);
    expect(lead.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      cells: expect.objectContaining({ source: po.body.docNo, days: '0', quantity: '100.0000' }),
    })]));
    const performance = await call('buyer', 'get', `/department-reports/vendor-performance${window}`);
    expect([performance.status, performance.body.error]).toEqual([200, undefined]);
    expect(performance.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      key: ids.supplier, cells: expect.objectContaining({ due_lines: '1', on_time: '1', received_lots: '1', rejected_lots: '0' }),
    })]));
    const tax = await call('fm', 'get', `/department-reports/sales-tax${window}`);
    expect([tax.status, tax.body.error]).toEqual([200, undefined]);
    expect(tax.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      source: expect.objectContaining({ type: 'LANDED_COST', id: st }),
      cells: expect.objectContaining({ direction: 'Input', tax: '51000.00' }),
    })]));
    const wht = await call('fm', 'get', `/department-reports/wht${window}`);
    expect([wht.status, wht.body.error]).toEqual([200, undefined]);
    expect(wht.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      source: expect.objectContaining({ id: p3.id }), cells: expect.objectContaining({ base: '14000.00', tax: '560.00' }),
    })]));
    expect((await call('buyer', 'get', `/department-reports/wht${window}`)).status).toBe(403);
  });

  it('refuses a PO for a GMP material from a vendor that is not its approved source (AVL_NOT_APPROVED)', async () => {
    const res = await call('buyer', 'post', '/purch/pos', {
      poDate: PO_DATE, vendorId: ids.other, poType: 'IMPORT', currency: 'USD', incoterm: 'CIF', lines: [{ itemId: ids.api, qty: '1', unitPrice: '10' }],
    });
    expect([res.status, res.body.error.code]).toEqual([422, 'AVL_NOT_APPROVED']);
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM purch.purchase_orders WHERE vendor_id = $1`, [ids.other]);
    expect(rows[0]!.n).toBe(0);
  });
});

describe('M3 segregation of duties (rule 9; build-plan M3): PO creator ≠ approver ≠ GRN receiver; payment creator ≠ approver', () => {
  const localPo = (who: string) =>
    orderAgainstRequisition(app, tokens[who]!, { poDate: PO_DATE, vendorId: ids.local, poType: 'LOCAL', currency: 'PKR', lines: [{ itemId: ids.spare, qty: '2', unitPrice: '500' }] });
  const grnOf = (who: string, po: { id: string; lines: { id: string }[] }) =>
    createGrnThroughGate(app, tokens[who]!, { poId: po.id, grnDate: GRN_DATE, locationId: ids.loc, lines: [{ poLineId: po.lines[0]!.id, qty: '2', manufacturer: 'Spares Co' }] });

  it('the PO creator does not approve it, even holding the approver role (submitted by them or by someone else)', async () => {
    const po = await localPo('buyerpm');
    expect((await call('buyerpm', 'post', `/purch/pos/${po.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
    const own = await approve('buyerpm', 'purch.purchase_orders', po.body.id);
    expect([own.status, own.body.error.code, own.body.error.message]).toEqual([403, 'SEGREGATION_OF_DUTIES', 'You cannot approve or reject your own document']);
    expect((await call('buyer', 'get', `/purch/pos/${po.body.id}`)).body.status).toBe('PENDING_APPROVAL');

    const po2 = await localPo('buyerpm');
    expect((await call('buyer', 'post', `/purch/pos/${po2.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
    const created = await approve('buyerpm', 'purch.purchase_orders', po2.body.id);
    expect([created.status, created.body.error.code, created.body.error.details.rule]).toEqual([403, 'SEGREGATION_OF_DUTIES', 'PO creator ≠ PO approver']);
    expect((await approve('pm', 'purch.purchase_orders', po2.body.id)).status).toBe(200);
  });

  it('neither the PO creator nor its approver receives the goods; another storekeeper does', async () => {
    const byCreator = await localPo('buyerstore');
    await call('buyerstore', 'post', `/purch/pos/${byCreator.body.id}/submit`);
    expect((await approve('pm', 'purch.purchase_orders', byCreator.body.id)).status).toBe(200);
    const g1 = await grnOf('buyerstore', byCreator.body);
    const r1 = await act('buyerstore', `/purch/grns/${g1.body.id}/post`);
    expect([r1.status, r1.body.error.code, r1.body.error.details.rule]).toEqual([403, 'SEGREGATION_OF_DUTIES', 'PO creator ≠ GRN receiver']);

    const byBuyer = await localPo('buyer');
    await call('buyer', 'post', `/purch/pos/${byBuyer.body.id}/submit`);
    expect((await approve('pmstore', 'purch.purchase_orders', byBuyer.body.id)).status).toBe(200);
    const g2 = await grnOf('pmstore', byBuyer.body);
    const r2 = await act('pmstore', `/purch/grns/${g2.body.id}/post`);
    expect([r2.status, r2.body.error.code, r2.body.error.details.rule]).toEqual([403, 'SEGREGATION_OF_DUTIES', 'PO approver ≠ GRN receiver']);
    expect((await act('store', `/purch/grns/${g2.body.id}/post`)).body.status).toBe('POSTED');
    expect((await act('store', `/purch/grns/${g1.body.id}/post`)).body.status).toBe('POSTED');
  });

  it('the payment creator (or submitter) does not approve it, even holding the Finance Manager role', async () => {
    const po = await localPo('buyer');
    await call('buyer', 'post', `/purch/pos/${po.body.id}/submit`);
    await approve('pm', 'purch.purchase_orders', po.body.id);
    const g = await grnOf('store', po.body);
    const grn = await act('store', `/purch/grns/${g.body.id}/post`);
    const inv = await call('acct', 'post', '/purch/vendor-invoices', {
      invoiceType: 'GOODS', poId: po.body.id, vendorInvoiceNo: 'SOD-1', invoiceDate: INV_DATE, lines: [{ grnLineId: grn.body.lines[0].id, qty: '2', unitPrice: '500' }],
    });
    expect((await act('acct', `/purch/vendor-invoices/${inv.body.id}/post`)).body.status).toBe('POSTED');
    const p = await call('apcfo', 'post', '/purch/vendor-payments', { vendorId: ids.local, paymentDate: PAY_DATE, reference: 'CHQ-SOD', allocations: [{ invoiceId: inv.body.id, amount: '1000' }] });
    expect((await call('apcfo', 'post', `/purch/vendor-payments/${p.body.id}/submit`)).body.status).toBe('PENDING_APPROVAL');
    const own = await approve('apcfo', 'purch.vendor_payments', p.body.id);
    expect([own.status, own.body.error.code]).toEqual([403, 'SEGREGATION_OF_DUTIES']);
    expect((await approvePayment(p.body.id)).status).toBe(200);
    expect((await act('ap', `/purch/vendor-payments/${p.body.id}/post`)).body.status).toBe('POSTED');
  });
});

it('balances the trial balance and inventory reconciliation after the full M3 to M8 workflow', async () => {
  const product = await arProductFixture({ price: '10', taxRate: '18' });
  const customerId = await arCustomer('1000');
  const invoice = await postArFixtureInvoice(customerId, product, '20');
  const banks = await arGet('ar', '/fin/receipt-banks');
  assertArOk(banks);
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId: banks.body[0].id, bankReference: 'M3-M8-COLLECTION', date: TODAY,
    amount: '226', whtAmount: '10', allocations: [{ invoiceId: invoice.id, amount: '236' }],
  });
  assertArOk(receipt, 201);
  assertArOk(await arPost('ar', `/fin/customer-receipts/${receipt.body.id}/post`, {}, true));
  const ledger = await arGet('fm', `/fin/customer-ledger?customerId=${customerId}`);
  expect(ledger.body.total).toBe('0.00');

  const trialBalance = await call('fm', 'get', `/fin/reports/trial-balance?from=2026-07-01&to=${TODAY}`);
  expect(trialBalance.status).toBe(200);
  const rows = (trialBalance.body as FinanceReportResult).rows;
  const total = rows.find((row) => row.key === 'total')!.cells;
  expect(total).toMatchObject({ opening: '0.00', closing: '0.00' });
  expect(new Decimal(total.debit!).eq(total.credit!)).toBe(true);
  expect(new Decimal(rows.find((row) => row.cells.code === '2110')!.cells.credit!).gt(0)).toBe(true);
  expect(rows.find((row) => row.cells.code === '1210')!.cells).toMatchObject({ debit: '236.00', credit: '236.00' });
  const inventory = await call('fm', 'get', `/fin/reports/inventory-valuation?to=${TODAY}`);
  expect(inventory.status).toBe(200);
  const balances = new Map((inventory.body as FinanceReportResult).rows.map((row) => [row.key, row.cells.value]));
  expect(balances.get('difference')).toBe('0.00');
  expect(balances.get('stock')).toBe(balances.get('gl'));
  await glEqualsLedger();
}, 60_000);

it('reconciles dashboard sales, receivables, payables, bank and stock with M3–M8 reports', async () => {
  const customer = await arCustomer('1000');
  const product = await arProductFixture({ price: '10', taxRate: '18', priceCustomerId: customer });
  const invoice = await postArFixtureInvoice(customer, product, '4');
  const credit = await arPost('ar', '/fin/credit-notes', {
    invoiceId: invoice.id, date: TODAY, reason: 'Approved price correction',
    lines: [{ kind: 'PRICE', invoiceLineId: invoice.posted.body.invoiceLines[0].id, amount: '10' }],
  });
  assertArOk(credit, 201);
  const submitted = await arPost('ar', `/fin/credit-notes/${credit.body.id}/submit`, {}, true);
  assertArOk(submitted);
  const approval = `/core/approvals/${submitted.body.approvedRequestId}/approve`;
  assertArOk(await arPost('sm', approval, arSign()));
  assertArOk(await arPost('fm', approval, arSign()));

  const response = await arGet('fm', '/dashboard');
  assertArOk(response);
  const d = response.body as ManagementDashboard;
  const tb = await arGet('fm', `/fin/reports/trial-balance?from=2026-07-01&to=${TODAY}`);
  assertArOk(tb);
  const rows = (tb.body as FinanceReportResult).rows;
  const revenue = rows.find((r) => r.cells.code === '4100')!;
  expect(d.sales?.today).toBe('230.00');
  expect(d.sales?.year).toBe(new Decimal(revenue.cells.closing!).negated().toFixed(2));
  expect(d.sales?.top).toContainEqual(expect.objectContaining({ id: customer, amount: '30.00' }));
  for (const bank of d.cash ?? []) expect(bank.amount).toBe(rows.find((r) => r.key === bank.id)?.cells.closing);
  expect(d.cash?.length).toBeGreaterThan(0);
  const ar = await arGet('fm', '/fin/ar-ageing');
  assertArOk(ar);
  expect(d.receivables?.buckets).toEqual(ar.body.totals.map((row: { amount: string }) => row.amount));
  expect(d.receivables?.total).toBe('35.40');
  const ap = await arGet('fm', '/purch/ap-ageing');
  assertArOk(ap);
  expect(d.payables?.total).toBe(ap.body.totals.total);
  const inv = await arGet('fm', '/fin/reports/inventory-valuation');
  assertArOk(inv);
  const stock = (inv.body as FinanceReportResult).rows.find((row) => row.key === 'stock')?.cells.value;
  expect(d.inventory?.total).toBe(stock);
  expect(d.inventory?.gl).toBe(stock);
  expect(Decimal.sum(0, ...Object.values(d.inventory?.categories ?? {})).toFixed(2)).toBe(stock);

  const qc = await arGet('qa', '/dashboard');
  assertArOk(qc);
  expect(qc.body).toHaveProperty('qc');
  expect(qc.body).not.toHaveProperty('cash');
  expect(qc.body).not.toHaveProperty('inventory.categories');
  const upcoming = await arGet('wm', '/dashboard/lots?kind=expiry&pageSize=1');
  assertArOk(upcoming);
  expect(upcoming.body).toMatchObject({ page: 1, pageSize: 1, total: expect.any(Number), items: expect.any(Array) });
  if (upcoming.body.items[0]) expect(upcoming.body.items[0]).not.toHaveProperty('value');
  expect((await arGet('ar', '/dashboard/lots?kind=expiry')).status).toBe(403);
  expect((await arGet('admin', '/dashboard')).status).toBe(403);
}, 60_000);

let traceBatch: { id: string; number: string; lotId: string; materials: string[]; invoices: string[] };

async function dashboardFor(from: string, to: string): Promise<ManagementDashboard> {
  const response = await call('fm', 'get', `/dashboard?from=${from}&to=${to}`);
  assertArOk(response);
  return response.body as ManagementDashboard;
}

it('ranks the top vendors by tax-exclusive posted purchases at the booked exchange rate', async () => {
  const invoices = await call('fm', 'get', '/purch/vendor-invoices?status=POSTED&pageSize=100');
  assertArOk(invoices);
  const totals = new Map<string, Decimal>();
  for (const row of invoices.body.items as VendorInvoiceDto[]) {
    expect(row.invoiceDate).toBe(INV_DATE);
    const value = new Decimal(row.goodsAmount).mul(row.exchangeRate).toDecimalPlaces(2);
    totals.set(row.vendorId, (totals.get(row.vendorId) ?? new Decimal(0)).plus(value));
  }
  const d = await dashboardFor(INV_DATE, INV_DATE);
  expect(d.topVendors?.map(({ id, amount }) => ({ id, amount }))).toEqual(
    [...totals].sort((a, b) => b[1].cmp(a[1])).slice(0, 5).map(([id, amount]) => ({ id, amount: amount.toFixed(2) })),
  );
  expect(d.topVendors?.[0]).toMatchObject({ id: ids.supplier, amount: '284820.00' });
  expect((await dashboardFor(PO_DATE, PO_DATE)).topVendors).toEqual([]);
});

it('compares minimum stock with the recorded valuation quantity, including equality and zero-stock items', async () => {
  const valuation = await call('fm', 'get', `/fin/reports/inventory-valuation?to=${TODAY}&itemId=${ids.api}`);
  assertArOk(valuation);
  const qty = (valuation.body as FinanceReportResult).rows.reduce((sum, row) =>
    sum.plus(row.cells.quantity ?? 0), new Decimal(0));
  expect(qty.gt(0)).toBe(true);
  const itemUrl = `/master/items/${ids.api}`;
  const rejected = await call('wm', 'patch', itemUrl, { minStockQty: '-1' });
  expect(rejected.status).toBe(400);
  await expect(inTx(users.wm!, () => client.query('UPDATE master.items SET min_stock_qty = -1 WHERE id = $1', [ids.api])))
    .rejects.toMatchObject({ code: '23514' });
  assertArOk(await call('wm', 'patch', itemUrl, { minStockQty: qty.minus('0.0001').toFixed(4) }));
  expect((await dashboardFor(TODAY, TODAY)).minimumStock).toEqual([]);
  assertArOk(await call('wm', 'patch', itemUrl, { minStockQty: qty.toFixed(4) }));
  const spare = await item('E2E-NO-STOCK', 'SPARE');
  assertArOk(await call('wm', 'patch', `/master/items/${spare}`, { minStockQty: '0' }));
  expect((await dashboardFor(TODAY, TODAY)).minimumStock).toEqual([
    expect.objectContaining({ id: ids.api, qty: qty.toFixed(4), minimum: qty.toFixed(4), unit: 'KG' }),
    expect.objectContaining({ id: spare, qty: '0.0000', minimum: '0.0000' }),
  ]);
  assertArOk(await call('wm', 'patch', itemUrl, { minStockQty: null }));
  expect((await dashboardFor(TODAY, TODAY)).minimumStock?.map((row) => row.id)).toEqual([spare]);
});

it('reconciles each sales segment grouping to posted revenue net of credit and honours the period', async () => {
  const d = await dashboardFor(TODAY, TODAY);
  expect(d.period).toEqual({ from: TODAY, to: TODAY });
  const tb = await call('fm', 'get', `/fin/reports/trial-balance?from=${TODAY}&to=${TODAY}`);
  assertArOk(tb);
  const account = (tb.body as FinanceReportResult).rows.find((row) => row.cells.code === '4100')!.cells;
  const net = new Decimal(account.credit!).minus(account.debit!).toFixed(2);
  expect(net).toBe('230.00');
  for (const kind of ['category', 'product', 'customer'] as const) {
    const rows = d.salesSegments?.[kind] ?? [];
    expect(Decimal.sum(0, ...rows.map((row) => row.amount)).toFixed(2)).toBe(net);
    if (kind !== 'category') expect(rows.map((row) => row.amount)).toEqual(['200.00', '30.00']);
  }
  expect((await dashboardFor(INV_DATE, INV_DATE)).salesSegments).toEqual({ category: [], product: [], customer: [] });
  expect((await call('fm', 'get', `/dashboard?from=${TODAY}&to=${INV_DATE}`)).status).toBe(400);
});

it('matches current assets, liabilities and equity to the Finance balance sheet', async () => {
  const d = await dashboardFor(INV_DATE, INV_DATE);
  const balanceSheet = await call('fm', 'get', `/fin/reports/balance-sheet?to=${d.asOf}`);
  assertArOk(balanceSheet);
  const sections = new Map((balanceSheet.body as FinanceReportResult).rows.map((row) => [row.key, row.cells.balance]));
  expect(d.balanceSheet).toEqual({ assets: sections.get('assets'), liabilities: sections.get('liabilities'), equity: sections.get('equity') });
  expect(sections.get('difference')).toBe('0.00');
  expect(Object.values(d.balanceSheet!).some((value) => !new Decimal(value).isZero())).toBe(true);
});

it('loads a posted document’s voucher lines and selects the exact posting for a batch issue', async () => {
  const { rows: [grn] } = await client.query<{ id: string }>(
    "SELECT id FROM purch.grns WHERE status = 'POSTED' ORDER BY id LIMIT 1",
  );
  const url = `/fin/journals/impact?sourceType=GRN&sourceId=${grn!.id}`;
  const impact = await call('fm', 'get', url);
  expect(impact.status).toBe(200);
  expect(impact.body.items).toEqual(expect.arrayContaining([expect.objectContaining({
    event: 'GRN_RECEIPT', sourceId: grn!.id,
    lines: expect.arrayContaining([expect.objectContaining({ accountCode: expect.any(String),
      debit: expect.any(String), credit: expect.any(String), costCenterId: null })]),
  })]));
  const journal = impact.body.items.find((entry: { event: string }) => entry.event === 'GRN_RECEIPT');
  const detail = await call('fm', 'get', `/fin/journals/${journal.id}`);
  expect(detail.status).toBe(200);
  expect(journal.lines).toEqual(detail.body.lines);
  expect((await call('buyer', 'get', url)).status).toBe(403);

  const { rows: [issue] } = await client.query<{ id: string; source_id: string }>(
    "SELECT id, ref_doc_id AS source_id FROM inv.stock_movements WHERE movement_type = 'ISSUE' AND value <> 0 ORDER BY id LIMIT 1",
  );
  const byMovement = await call('fm', 'get',
    `/fin/journals/impact?sourceType=PROD_ORDER&sourceId=${issue!.source_id}&movementId=${issue!.id}&events=MATERIAL_ISSUE`);
  expect(byMovement.status).toBe(200);
  expect(byMovement.body.items).toHaveLength(1);
  expect(byMovement.body.items[0]).toMatchObject({ event: 'MATERIAL_ISSUE', sourceId: issue!.source_id });
  expect((await call('fm', 'get', `${url}&movementId=${issue!.id}`)).status).toBe(404);
});

it('ranks net expense accounts in the period from the trial balance and hides them from QA', async () => {
  const [accounts, tb] = await Promise.all([call('fm', 'get', '/fin/accounts?pageSize=200'),
    call('fm', 'get', `/fin/reports/trial-balance?from=${TODAY}&to=${TODAY}`)]);
  assertArOk(accounts);
  assertArOk(tb);
  const expenseCodes = new Set((accounts.body.items as AccountDto[]).filter((row) => row.type === 'EXPENSE').map((row) => row.code));
  const ranking = (tb.body as FinanceReportResult).rows.filter((row) => expenseCodes.has(row.cells.code!))
    .map((row) => ({ id: row.key, amount: new Decimal(row.cells.debit!).minus(row.cells.credit!) }))
    .filter((row) => row.amount.gt(0))
    .sort((a, b) => b.amount.cmp(a.amount) || new Decimal(a.id).cmp(b.id)).slice(0, 5);
  expect(ranking.length).toBeGreaterThan(0);
  expect((await dashboardFor(TODAY, TODAY)).topExpenses?.map(({ id, amount }) => ({ id, amount }))).toEqual(
    ranking.map(({ id, amount }) => ({ id, amount: amount.toFixed(2) })),
  );
  const qa = await arGet('qa', '/dashboard');
  assertArOk(qa);
  for (const key of ['topVendors', 'salesSegments', 'balanceSheet', 'topExpenses']) expect(qa.body).not.toHaveProperty(key);
});

it('traces two actual GRN lots through a batch and two customers in both directions', async () => {
  const materials: string[] = [];
  const customers = [await arCustomer('1000'), await arCustomer('1000')];
  const product = await arProductFixture({ price: '10', taxRate: '18', priceCustomerId: customers[0], receiveMaterials: async ({ itemId, locationId, prefix }) => {
    const source = await approvedSource(ids.local!, itemId);
    const lots = [];
    for (const index of [1, 2]) {
      const po = await orderAgainstRequisition(app, tokens['buyer']!, { poDate: PO_DATE, vendorId: ids.local, poType: 'LOCAL', currency: 'PKR',
        lines: [{ itemId, qty: '0.5', unitPrice: '1010' }] });
      expect(po.status).toBe(201);
      expect((await call('buyer', 'post', `/purch/pos/${po.body.id}/submit`)).status).toBe(200);
      expect((await approve('pm', 'purch.purchase_orders', po.body.id)).status).toBe(200);
      const grn = await createGrnThroughGate(app, tokens['store']!, { poId: po.body.id, grnDate: GRN_DATE, locationId,
        lines: [{ poLineId: po.body.lines[0].id, qty: '0.5', approvedSourceId: source, mfrBatchNo: `${prefix}-${index}`,
          mfgDate: '2026-06-01', expiryDate: '2028-05-31', retestDate: '2027-05-31' }] });
      assertArOk(grn, 201);
      const posted = await act('store', `/purch/grns/${grn.body.id}/post`);
      assertArOk(posted);
      const lotId: string = posted.body.lines[0].lotId;
      materials.push(lotId);
      const summary = await arGet('wm', `/traceability/lots/${lotId}`);
      assertArOk(summary);
      lots.push({ lotNo: summary.body.number as string, qty: '0.5' });
    }
    return lots;
  } });
  const list = await arPost('sm', '/master/price-lists', {
    code: 'TRACE-SECOND', name: 'Second recall customer', currency: 'PKR', validFrom: TODAY, customerId: customers[1],
  });
  assertArOk(list, 201);
  const pricePath = `/master/price-lists/${list.body.id}`;
  assertArOk(await arPost('sm', `${pricePath}/lines`, { itemId: product.itemId, uomId: product.uomId, unitPrice: '10' }), 201);
  const submitted = await arPost('sm', `${pricePath}/submit`);
  assertArOk(submitted);
  assertArOk(await arPost('sm2', `/core/approvals/${submitted.body.approvalId}/approve`, arSign()));
  const invoices = [];
  for (const [index, qty] of ['12', '7'].entries()) {
    const customer = customers[index]!;
    const address = await arPost('se', `/master/customers/${customer}/addresses`,
      { type: 'SHIPPING', line1: `Recall Avenue ${index+1}`, city: 'Lahore', province: 'Punjab', isDefault: true });
    assertArOk(address, 201);
    invoices.push(await postArFixtureInvoice(customer, product, qty));
  }

  const start = performance.now();
  const backward = await arGet('qa', `/traceability/graph?kind=BATCH&id=${product.orderId}`);
  assertArOk(backward);
  expect(performance.now()-start).toBeLessThan(5000);
  const batch = (backward.body as TraceGraph).batches[0]!;
  expect(batch).toMatchObject({ number: product.lotNo, formulaVersion: 1, records: [{ version: 1, status: 'CURRENT' }] });
  expect(batch.materials.map((m) => m.id)).toEqual(materials);
  for (const [index, material] of batch.materials.entries()) {
    expect(material).toMatchObject({ issued:'0.5000', receipt: { number: expect.stringMatching(/^GRN-/),
      manufacturer:'Hebei Pharma', manufacturerBatch: expect.stringMatching(new RegExp(`-${index+1}$`)) } });
  }
  expect(batch.outputs[0]?.qc.results).toMatchObject([{ test: 'Identification', passed: true, reviewed: true }]);
  for (const id of materials) {
    const forward = await arGet('wm', `/traceability/graph?kind=LOT&id=${id}`);
    assertArOk(forward);
    expect((forward.body as TraceGraph).affectedLots.map((lot) => lot.id)).toEqual([product.lotId]);
    expect(forward.body.deliveries.map((row: TraceGraph['deliveries'][number]) => [row.quantity, row.invoices[0]?.number]))
      .toEqual([['12.0000', invoices[0]!.posted.body.docNo], ['7.0000', invoices[1]!.posted.body.docNo]]);
  }
  const fromFg = await arGet('qa', `/traceability/graph?kind=LOT&id=${product.lotId}`);
  assertArOk(fromFg);
  expect(fromFg.body.batches[0].id).toBe(product.orderId);
  traceBatch = { id: product.orderId, number: product.lotNo, lotId: product.lotId, materials,
    invoices: invoices.map((r) => String(r.posted.body.docNo)) };
}, 60_000);

function pdfText(pdf: Buffer) {
  const raw = pdf.toString('latin1');
  return [...raw.matchAll(/stream\r?\n/g)].flatMap((stream) => {
    const pos = stream.index + stream[0].length;
    try { return [inflateSync(pdf.subarray(pos, raw.indexOf('endstream',pos))).toString('latin1')]; } catch { return []; }
  }).flatMap((stream) => [...stream.matchAll(/\[(.*?)\]\s*TJ/gs)])
    .flatMap((entry) => [...entry[1]!.matchAll(/<([0-9a-f]+)>/gi)])
    .map((entry) => Buffer.from(entry[1]!,'hex').toString('latin1')).join('');
}

it('renders recall lots, deliveries, quantities and recorded addresses with a verifiable SHA-256', async () => {
  const path = `/traceability/recall.pdf?kind=LOT&id=${traceBatch.materials[0]}`;
  const res = await arGetPdf('qa', path);
  assertArOk(res);
  const pdf = res.body as Buffer;
  expect(res.headers['x-content-sha256']).toBe(createHash('sha256').update(pdf).digest('hex'));
  const text = pdfText(pdf);
  for (const word of ['Recall report',traceBatch.number,'Recall Avenue 1','Recall Avenue 2','12.0000','7.0000']) expect(text).toContain(word);
  expect((await arGet('se', `/traceability/graph?kind=BATCH&id=${traceBatch.id}`)).status).toBe(403);
  expect((await arGet('se', path)).status).toBe(403);
});

it('finds exact and prefix document numbers without leaking unauthorized records', async () => {
  const find = async (actor: 'qa' | 'ar' | 'wm' | 'admin', query: string) => {
    const response = await arGet(actor, `/dashboard/search?q=${encodeURIComponent(query)}`);
    assertArOk(response);
    return response.body as NumberMatch[];
  };
  const invoice = traceBatch.invoices[0]!;
  expect(await find('ar', invoice.toLowerCase())).toContainEqual(expect.objectContaining({ kind:'SI',number:invoice }));
  expect(await find('qa', invoice)).toEqual([]);
  expect(await find('admin', traceBatch.number)).toEqual([]);
  expect(await find('wm', traceBatch.number.slice(0,-1))).toContainEqual({ kind:'BATCH', id:traceBatch.id, number:traceBatch.number });
  expect(await find('qa', traceBatch.number)).toContainEqual({ kind:'LOT', id:traceBatch.lotId, number:traceBatch.number });
  expect(await find('wm','%_')).toEqual([]);
});

it('review of PR #8: sales include toll conversion and material charges; receivables = ageing and GL AR less advances', async () => {
  const tollCustomer = await arCustomer('100000', true);
  const toll = await arProductFixture({ price: '1', taxRate: '18', qty: '1000', tollCustomerId: tollCustomer, albertMaterialCost: '101' });
  const tollInvoice = await postArFixtureInvoice(tollCustomer, toll, '1000');
  expect(tollInvoice.posted.body.kind).toBe('TOLL_INVOICE');
  const banks = await arGet('ar', '/fin/receipt-banks');
  assertArOk(banks);
  // Part paid with customer WHT, plus an advance (receipt above the allocation).
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId: tollCustomer, bankAccountId: String(banks.body[0].id), bankReference: 'DASH-REVIEW', date: TODAY,
    amount: '500', whtAmount: '20', allocations: [{ invoiceId: tollInvoice.id, amount: '400' }],
  });
  assertArOk(receipt, 201);
  assertArOk(await arPost('ar', `/fin/customer-receipts/${receipt.body.id}/post`, {}, true));

  const d = (await arGet('fm', '/dashboard')).body as ManagementDashboard;
  const tb = await arGet('fm', `/fin/reports/trial-balance?from=2026-07-01&to=${TODAY}`);
  assertArOk(tb);
  const closing = (code: string) => new Decimal((tb.body as FinanceReportResult).rows.find((r) => r.cells.code === code)?.cells.closing ?? '0');
  expect(d.sales?.year).toBe(closing('4100').plus(closing('4200')).negated().toFixed(2));
  const ageing = await arGet('fm', '/fin/ar-ageing');
  assertArOk(ageing);
  const buckets = Decimal.sum(0, ...ageing.body.totals.map((row: { amount: string }) => row.amount));
  const advances = Decimal.sum(0, ...ageing.body.advances.map((row: { amount: string }) => row.amount));
  expect(advances.toFixed(2)).not.toBe('0.00');
  expect(d.receivables?.total).toBe(buckets.toFixed(2));
  expect(d.receivables?.buckets).toEqual(ageing.body.totals.map((row: { amount: string }) => row.amount));
  expect(new Decimal(d.receivables!.total).minus(advances).toFixed(2)).toBe(closing('1210').toFixed(2));
}, 60_000);

it('switches the primary party contact and includes it in recall and newly dispatched delivery PDFs', async () => {
  const trace = await arGet('qa', `/traceability/graph?kind=BATCH&id=${traceBatch.id}`);
  assertArOk(trace);
  const recallCustomer: string = trace.body.deliveries[0].customerId;
  const contact = { name: 'Recall Liaison', designation: 'Quality lead', phone: '+92 12345', email: 'recall@example.test', isPrimary: true };
  assertArOk(await arPost('se', `/master/customers/${recallCustomer}/contacts`, contact), 201);
  const recall = await arGetPdf('qa', `/traceability/recall.pdf?kind=BATCH&id=${traceBatch.id}`);
  assertArOk(recall);
  expect(pdfText(recall.body as Buffer)).toContain('Recall Liaison');

  const customerId = await arCustomer('1000');
  const url = `/master/customers/${customerId}/contacts`;
  const first = await arPost('se', url, { ...contact, name: 'Previous Contact' });
  assertArOk(first, 201);
  const primary = await arPost('se', url, { ...contact, name: 'Delivery Liaison' });
  assertArOk(primary, 201);
  expect((await arGet('se', url)).body.map((row: { isPrimary: boolean }) => row.isPrimary)).toEqual([true, false]);
  expect((await arPost('qa', url, contact)).status).toBe(403);
  expect((await arPost('se', url, { ...contact, email: 'invalid' })).status).toBe(400);
  const vendorUrl = `/master/vendors/${ids.local}/contacts`;
  const vendor = await call('buyer', 'post', vendorUrl, { ...contact, name: 'Supplier Contact' });
  assertArOk(vendor, 201);
  const edited = await call('buyer', 'patch', `${vendorUrl}/${vendor.body.id}`, { ...contact, name: 'Updated Supplier' });
  assertArOk(edited);
  expect(edited.body.name).toBe('Updated Supplier');
  expect((await call('buyer', 'patch', `${vendorUrl}/${primary.body.id}`, contact)).status).toBe(404);

  const product = await arProductFixture({ price: '5', taxRate: '0', priceCustomerId: customerId });
  const delivery = await arDelivery(customerId, product, '1');
  const note = await arGetPdf('sk', `/sales/deliveries/${delivery.deliveryId}/note/pdf`);
  assertArOk(note);
  const text = pdfText(note.body as Buffer);
  expect(text).toContain('Delivery Liaison');
  expect(text).toContain('recall@example.test');
  expect(text).not.toContain('Previous Contact');
}, 60_000);

it('tracks procurement through payment and keeps unbilled dispatches until an invoice posts', async () => {
  const procurement = await call('fm', 'get', '/document-tracking?view=procurement&status=POSTED&from=2026-11-01&to=2026-11-30');
  expect(procurement.status, JSON.stringify(procurement.body.error)).toBe(200);
  expect(procurement.body.items).toContainEqual(expect.objectContaining({ stages: expect.objectContaining({
    pr: expect.objectContaining({ status: 'CONVERTED' }), po: expect.objectContaining({ status: 'CLOSED' }),
    igp: expect.objectContaining({ status: 'RECORDED' }), grn: expect.objectContaining({ status: 'POSTED' }),
    qc: expect.objectContaining({ status: expect.any(String) }),
    invoice: expect.objectContaining({ status: 'POSTED' }), payment: expect.objectContaining({ status: 'POSTED' }),
  }) }));
  const customerId = await arCustomer('1000');
  const product = await arProductFixture({ price: '5', taxRate: '0', priceCustomerId: customerId });
  const delivery = await arDelivery(customerId, product, '4');
  const detail = await arGet('sk', '/sales/deliveries/' + delivery.deliveryId);
  assertArOk(detail);
  const query = '/document-tracking?view=uninvoiced&search=' + encodeURIComponent(detail.body.docNo);
  const before = await arGet('fm', query);
  assertArOk(before);
  expect(before.body.items).toHaveLength(1);
  expect(before.body.items[0]).toMatchObject({ unbilledQty: '4.0000', stages: { do: { id: delivery.deliveryId } } });
  const invoice = await arPost('ar', '/fin/sales-invoices', { customerId, date: TODAY, deliveryLineIds: [delivery.lineId] });
  assertArOk(invoice, 201);
  expect((await arGet('fm', query)).body.total).toBe(1);
  assertArOk(await arPost('ar', '/fin/sales-invoices/' + invoice.body.id + '/post', {}, true));
  expect((await arGet('fm', query)).body.total).toBe(0);
  const visible = await arGet('fm', '/document-tracking?view=sales&search=' + encodeURIComponent(detail.body.docNo));
  assertArOk(visible);
  expect(visible.body.items[0].stages.invoice).toMatchObject({ id: invoice.body.id, status: 'POSTED' });
  const sales = await arGet('se', '/document-tracking?view=sales&search=' + encodeURIComponent(detail.body.docNo));
  assertArOk(sales);
  expect(sales.body.items[0].stages.invoice).toBeNull();
  expect((await arGet('qa', '/document-tracking?view=procurement')).status).toBe(403);
}, 60_000);

it('uses configured expiry and slow-stock horizons in dashboard counts and drilldowns', async () => {
  const set = (key: string, days: number) => inTx('1', () => client.query(
    'INSERT INTO core.settings (key,value) VALUES ($1,to_jsonb($2::integer)) ON CONFLICT (company_id,key) DO UPDATE SET value=EXCLUDED.value',
    [key, days],
  ));
  await set('inv.alert.near_expiry_days', 1);
  await set('inv.alert.slow_moving_days', 1);
  const before = await arGet('wm', '/dashboard');
  assertArOk(before);
  expect(before.body.inventory).toMatchObject({ expiringDays: 1, expiringCount: 0 });
  expect(before.body.slowStock.days).toBe(1);
  const slow = await arGet('wm', '/dashboard/slow-stock');
  assertArOk(slow);
  expect(slow.body.total).toBe(before.body.slowStock.count);
  expect(slow.body.items).toContainEqual(expect.objectContaining({ id: ids.api, code: 'E2E-API' }));
  expect((await arGet('ar', '/dashboard/slow-stock')).status).toBe(403);
  await set('inv.alert.near_expiry_days', 730);
  await set('inv.alert.slow_moving_days', 730);
  const after = await arGet('wm', '/dashboard');
  assertArOk(after);
  expect(after.body.inventory.expiringCount).toBeGreaterThan(0);
  expect(after.body.slowStock).toEqual({ days: 730, count: 0 });
  const expiry = await arGet('wm', '/dashboard/lots?kind=expiry');
  assertArOk(expiry);
  expect(expiry.body.total).toBe(after.body.inventory.expiringCount);
});

it('records an import proforma, shipment and customs clearance without a journal', async () => {
  const importPo = await one("SELECT id FROM purch.purchase_orders WHERE po_type='IMPORT' AND status<>'CANCELLED' ORDER BY id LIMIT 1");
  const localPo = await one("SELECT id FROM purch.purchase_orders WHERE po_type='LOCAL' ORDER BY id LIMIT 1");
  const before = await one('SELECT count(*) AS id FROM fin.journal_entries');
  const input = { poId: importPo, proformaNo: 'PI-2026-1', proformaDate: PO_DATE, amount: '170.50' };
  expect((await call('buyer', 'post', '/purch/imports', { ...input, poId: localPo })).status).toBe(400);
  expect((await call('store', 'post', '/purch/imports', input)).status).toBe(403);
  const record = await call('buyer', 'post', '/purch/imports', input);
  expect(record.status, JSON.stringify(record.body)).toBe(201);
  expect(record.body).toMatchObject({ docNo: expect.stringMatching(/^IMP-/), poId: importPo, currency: 'USD', status: 'PLANNED' });
  expect((await call('buyer', 'post', '/purch/imports', input)).status).toBe(409);
  const route = '/purch/imports/' + record.body.id;
  expect((await call('buyer', 'post', route + '/clear-customs', { clearedOn: INV_DATE })).status).toBe(409);
  const shipment = { billOfLading: 'BL-1', vessel: 'Test Vessel', etd: PO_DATE, eta: GRN_DATE };
  expect((await call('buyer', 'post', route + '/sail', { ...shipment, eta: '2026-10-01' })).status).toBe(400);
  expect((await call('buyer', 'post', route + '/sail', shipment)).body.status).toBe('IN_TRANSIT');
  expect((await call('buyer', 'post', route + '/arrive', { arrivedOn: GRN_DATE })).body.status).toBe('ARRIVED');
  expect((await call('buyer', 'post', route + '/file-customs', { gdNo: 'GD-1', filedOn: GRN_DATE, customsAgent: 'Test Agent' })).body.status).toBe('CUSTOMS_FILED');
  expect((await call('buyer', 'post', route + '/clear-customs', { clearedOn: INV_DATE })).body.status).toBe('CLEARED');
  expect((await call('buyer', 'get', '/purch/imports?search=GD-1')).body.items).toHaveLength(1);
  expect(await one('SELECT count(*) AS id FROM fin.journal_entries')).toBe(before);
});
