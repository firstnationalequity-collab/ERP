import { Decimal } from 'decimal.js';
import { beforeAll, expect, it } from 'vitest';
import type { FinanceReport, FinanceReportResult, FiscalPeriodDto, PeriodCloseBlocker } from '@albert/shared';
import { companyToday } from '../../../core/dates';
import { runSeed } from '../../../db/seed/run';
import { arCustomer, arDelivery, arGet, arPost, arProductFixture, arSign, assertArOk, postArFixtureInvoice, type ArProductFixture } from '../../../test/ar-delivery-fixtures';
import { glEqualsLedger } from '../../../test/gl-ledger';
import { sql } from 'drizzle-orm';
import { systemContext, withTransaction } from '../../../db/client';

const today = companyToday();
let product: ArProductFixture;
let invoiceId: string;
let periodPath: string;
let batchBlocker: PeriodCloseBlocker | undefined;
const drafts: Record<'sales' | 'receipt' | 'journal', string> = { sales: '', receipt: '', journal: '' };

async function closeBlockers() {
  const response = await arGet('fm', `${periodPath}/checklist`);
  assertArOk(response);
  return response.body.blockers as PeriodCloseBlocker[];
}

beforeAll(async () => {
  await runSeed({ nodeEnv: 'test' });
  const periods = await arGet('fm', '/core/fiscal-periods');
  assertArOk(periods);
  const current = (periods.body as FiscalPeriodDto[]).find((p) => p.startDate <= today && p.endDate >= today)!;
  periodPath = `/core/fiscal-periods/${current.id}`;
  product = await arProductFixture({ price: '10', taxRate: '18', afterMaterialIssue: async (orderId) => {
    batchBlocker = (await closeBlockers()).find((row) => row.kind === 'PROD_ORDER' && row.id === orderId);
  } });
  const customerId = await arCustomer('1000');
  const invoice = await postArFixtureInvoice(customerId, product, '20');
  invoiceId = invoice.id;
  const banks = await arGet('ar', '/fin/receipt-banks');
  assertArOk(banks);
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId: String(banks.body[0].id), bankReference: 'REPORTS-WHT',
    date: today, amount: '226', whtAmount: '10', allocations: [{ invoiceId, amount: '236' }],
  });
  assertArOk(receipt, 201);
  assertArOk(await arPost('ar', `/fin/customer-receipts/${receipt.body.id}/post`, {}, true));
}, 120_000);

async function report(type: FinanceReport, query: Record<string, string> = {}) {
  const response = await arGet('fm', `/fin/reports/${type}?${new URLSearchParams(query)}`);
  assertArOk(response);
  return response.body as FinanceReportResult;
}

it('balances the trial balance through manufacturing, dispatch, invoice and receipt', async () => {
  const { rows } = await report('trial-balance', { from: '2026-07-01', to: today });
  const total = rows.find((row) => row.key === 'total')!.cells;
  expect(total).toMatchObject({ opening: '0.00', closing: '0.00' });
  expect(total.debit).toEqual(total.credit);
  expect(new Decimal(total.debit!).gte('236.00')).toBe(true);
  expect(rows.find((row) => row.cells.code === '1210')?.cells).toMatchObject({ debit: '236.00', credit: '236.00', closing: '0.00' });
});

it('reconciles both balance sheet snapshots and shows current-year profit', async () => {
  const { rows } = await report('balance-sheet', { to: today, compareTo: '2026-07-01' });
  const cells = (id: string) => rows.find((row) => row.key === id)!.cells;
  expect(cells('assets').balance).toEqual(cells('rightSide').balance);
  expect(cells('difference')).toMatchObject({ balance: '0.00', comparison: '0.00' });
  expect(new Decimal(cells('ytd').balance!).isZero()).toBe(false);
});

it('reconciles profit and loss with the balance sheet and provides a chosen prior period', async () => {
  const { rows } = await report('profit-loss', {
    from: '2026-11-01', to: today, compareFrom: '2026-10-01', compareTo: '2026-10-31',
  });
  const profit = rows.find((row) => row.key === 'profit')!.cells;
  const balance = await report('balance-sheet', { to: today });
  expect(profit).toMatchObject({ ytd: balance.rows.find((row) => row.key === 'ytd')!.cells.balance, comparison: '0.00' });
  expect(new Decimal(profit.period!).gt(0)).toBe(true);
});

it('links ledger transactions to their sources and keeps the running balance', async () => {
  const tb = await report('trial-balance');
  const accountId = tb.rows.find((row) => row.cells.code === '1210')!.key;
  const ledger = await report('general-ledger', { accountId, from: today, to: today });
  expect(ledger.rows).toMatchObject([
    { cells: { debit: '236.00', credit: '0.00', balance: '236.00' }, source: { id: invoiceId, type: 'SALES_INVOICE' } },
    { cells: { debit: '0.00', credit: '236.00', balance: '0.00' }, source: { type: 'CUSTOMER_RECEIPT' } },
  ]);
  expect((await arGet('ar', '/fin/reports/trial-balance')).status).toBe(403);
});

it('reconciles the historical stock ledger to the inventory control account, even with a filtered detail', async () => {
  const valuation = await report('inventory-valuation', { to: today });
  const value = (key: string) => valuation.rows.find((row) => row.key === key)!.cells.value;
  expect(value('stock')).toBe(value('gl'));
  expect(value('difference')).toBe('0.00');
  expect(new Decimal(value('stock')!).gt(0)).toBe(true);
  // Per inventory account (review 03-12-2026): every mapped account's stock equals its GL balance.
  const perAccount = valuation.rows.filter((row) => row.key.startsWith('account:') && row.key.endsWith(':difference'));
  expect(perAccount.length).toBeGreaterThan(0);
  expect(perAccount.map((row) => row.cells.value)).toEqual(perAccount.map(() => '0.00'));
  const stockAccount = valuation.rows.find((row) => row.key.endsWith(':stock') && String(row.cells.item).startsWith('1310 '));
  expect(stockAccount?.cells.value).toBe(value('stock'));
  const filtered = await report('inventory-valuation', { to: today, lotId: product.lotId, locationId: product.ready });
  expect(filtered.rows.find((row) => row.key === 'stock')?.cells.value).toBe(value('stock'));
  expect(filtered.rows.find((row) => row.key === 'difference')?.cells.value).toBe('0.00');
  expect(filtered.rows.some((row) => row.cells.lot === product.lotNo)).toBe(true);
  const earlier = await report('inventory-valuation', { to: '2026-11-01' });
  expect(earlier.rows.find((row) => row.key === 'stock')?.cells.value).toBe('0.00');
});

it('includes output and dispatch in the item/lot ledger with an accurate running balance', async () => {
  const ledger = await report('stock-ledger', { lotId: product.lotId, from: today, to: today });
  const types = ledger.rows.map((row) => row.cells.type);
  expect(types).toContain('OUTPUT');
  expect(types).toContain('DISPATCH');
  expect(ledger.rows.find((row) => row.cells.type === 'DISPATCH')?.cells).toMatchObject({
    quantity: '-20.0000', runningQty: '4980.0000',
  });
});

it('shows source material and final cost information for a closed production batch', async () => {
  const result = await report('batch-cost', { batchId: product.orderId, to: today });
  expect(result.rows).toHaveLength(1);
  const row = result.rows[0]!;
  expect(row).toMatchObject({ source: { type: 'PROD_ORDER', id: product.orderId }, cells: {
    batchNo: product.lotNo, status: 'Closed', returned: '0.00', conversion: '0.00',
  } });
  expect(new Decimal(row.cells.issued!).eq(row.cells.cost!)).toBe(true);
  expect(new Decimal(row.cells.cost!).gt(0)).toBe(true);
  expect(new Decimal(row.cells.yieldPct!).gt(0)).toBe(true);
  expect(row.cells.unitCost).toMatch(/^\d+\.\d{6}$/);
});

it('lists sales invoices, receipts, and journals that are unposted, and WIP while a batch remains open', async () => {
  expect(batchBlocker).toMatchObject({ id: product.orderId, kind: 'PROD_ORDER', status: 'IN_PROCESS', blocking: false });
  expect(new Decimal(batchBlocker!.wip!).gt(0)).toBe(true);
  const customerId = await arCustomer('1000');
  const delivery = await arDelivery(customerId, product, '1');
  const sales = await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [delivery.lineId] });
  assertArOk(sales, 201);
  const banks = await arGet('ar', '/fin/receipt-banks');
  assertArOk(banks);
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId: String(banks.body[0].id), bankReference: 'DRAFT-RECEIPT', date: today, amount: '10', allocations: [],
  });
  assertArOk(receipt, 201);
  const tb = await report('trial-balance');
  const account = (code: string) => tb.rows.find((row) => row.cells.code === code)!.key;
  const journal = await arPost('acct', '/fin/manual-journals', {
    date: today, narration: 'Unposted month end adjustment', lines: [
      { accountId: account('5300'), debit: '10', credit: '0' },
      { accountId: account('1110'), debit: '0', credit: '10' },
    ],
  });
  assertArOk(journal, 201);
  const blockers = await closeBlockers();
  expect(blockers).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'SALES_INVOICE', id: sales.body.id, status: 'DRAFT' }),
    expect.objectContaining({ kind: 'CUSTOMER_RECEIPT', id: receipt.body.id, status: 'DRAFT' }),
    expect.objectContaining({ kind: 'JOURNAL', id: journal.body.id, status: 'DRAFT' }),
  ]));
  expect(blockers.some((row) => row.kind === 'PROD_ORDER' && row.id === product.orderId)).toBe(false);
  Object.assign(drafts, { sales: String(sales.body.id), receipt: String(receipt.body.id), journal: String(journal.body.id) });
});

async function closeEarlierPeriods() {
  const periods = (await arGet('fm', '/core/fiscal-periods')).body as FiscalPeriodDto[];
  for (const p of periods.filter((row) => row.status === 'OPEN' && row.endDate < today).sort((a, b) => a.startDate.localeCompare(b.startDate))) {
    assertArOk(await arPost('fm', `/core/fiscal-periods/${p.id}/close`, { reason: 'Close earlier period' }));
  }
}
/** Close the period straight in the database as SYSTEM, with its status history: the DB guard (0069) must refuse. */
const closeInDatabase = () => withTransaction(systemContext('DB period close guard test'), async (tx) => {
  const id = periodPath.split('/').at(-1)!;
  await tx.execute(sql`INSERT INTO core.status_history (entity_table, entity_id, from_status, to_status, actor_id, reason)
    VALUES ('core.fiscal_periods', ${id}, 'OPEN', 'CLOSED', 1, 'DB guard test')`);
  await tx.execute(sql`UPDATE core.fiscal_periods SET status = 'CLOSED' WHERE id = ${id}`);
});

it('refuses to close a period over unposted documents, even when acknowledged, in the service and the database (owner 03-12)', async () => {
  await closeEarlierPeriods();
  const invoice = await arGet('ar', `/fin/sales-invoices/${invoiceId}`);
  const credit = await arPost('arsm', '/fin/credit-notes', { invoiceId, date: today, reason: 'Price adjustment',
    lines: [{ kind: 'PRICE', invoiceLineId: invoice.body.invoiceLines[0].id, amount: '1' }] });
  assertArOk(credit, 201);
  const checklist = await arGet('fm', `${periodPath}/checklist`);
  assertArOk(checklist);
  const unposted = (checklist.body.blockers as PeriodCloseBlocker[]).filter((row) => row.blocking);
  expect(unposted.map((row) => `${row.kind}:${row.id}`).sort()).toEqual([
    `CREDIT_NOTE:${credit.body.id}`, `CUSTOMER_RECEIPT:${drafts.receipt}`, `JOURNAL:${drafts.journal}`, `SALES_INVOICE:${drafts.sales}`,
  ].sort());
  for (const body of [{ reason: 'Month end' }, { reason: 'Month end', acknowledged: true, checklistVersion: checklist.body.version }]) {
    const refused = await arPost('fm', `${periodPath}/close`, body);
    expect([refused.status, refused.body.error.code]).toEqual([422, 'PERIOD_HAS_UNPOSTED']);
    expect(refused.body.error.details.unposted).toHaveLength(4);
  }
  await expect(closeInDatabase()).rejects.toThrow(/PERIOD_HAS_UNPOSTED/);

  // Each kind clears by cancelling, or (a JV, which has no cancel) by posting and reversing it.
  for (const path of [`/fin/sales-invoices/${drafts.sales}`, `/fin/customer-receipts/${drafts.receipt}`, `/fin/credit-notes/${credit.body.id}`]) {
    assertArOk(await arPost('ar', `${path}/cancel`, { reason: 'Not needed at month end' }));
  }
  const jv = `/fin/manual-journals/${drafts.journal}`;
  const submitted = await arPost('acct', `${jv}/submit`);
  assertArOk(submitted);
  assertArOk(await arPost('fm', `/core/approvals/${submitted.body.approvalId}/approve`, arSign()));
  assertArOk(await arPost('acct', `${jv}/post`, {}, true));
  expect((await closeBlockers()).filter((row) => row.blocking)).toEqual([]);
  assertArOk(await arPost('fm', `${jv}/reverse`, { ...arSign('REVERSED'), date: today }, true));
});

it('warns about an open batch with WIP: the close needs a current acknowledgement, which the audit keeps (owner 03-12)', async () => {
  let closed = false;
  await expect(arProductFixture({ price: '10', taxRate: '18', afterMaterialIssue: async (orderId) => {
    const checklist = await arGet('fm', `${periodPath}/checklist`);
    assertArOk(checklist);
    const blockers = checklist.body.blockers as PeriodCloseBlocker[];
    expect(blockers.filter((row) => row.blocking)).toEqual([]);
    const warning = blockers.find((row) => row.kind === 'PROD_ORDER' && row.id === orderId);
    expect(warning).toMatchObject({ blocking: false });
    expect(new Decimal(warning!.wip!).gt(0)).toBe(true);
    for (const body of [{ reason: 'Month end' }, { reason: 'Month end', acknowledged: true, checklistVersion: '0'.repeat(64) }]) {
      const refused = await arPost('fm', `${periodPath}/close`, body);
      expect([refused.status, refused.body.error.code]).toEqual([422, 'ACKNOWLEDGEMENT_REQUIRED']);
    }
    const ok = await arPost('fm', `${periodPath}/close`, { reason: 'Month end with open batch', acknowledged: true, checklistVersion: checklist.body.version });
    assertArOk(ok);
    expect(ok.body.status).toBe('CLOSED');
    const reason = await withTransaction(systemContext('Read close audit'), async (tx) => (await tx.execute<{ reason: string }>(sql`
      SELECT reason FROM core.status_history WHERE entity_table = 'core.fiscal_periods' AND entity_id = ${periodPath.split('/').at(-1)!}
      ORDER BY id DESC LIMIT 1`)).rows[0]!.reason);
    expect(reason).toContain('Acknowledged open batches with WIP');
    expect(reason).toContain(warning!.docNo);
    closed = true;
  } })).rejects.toThrow(/PERIOD_CLOSED/); // the rest of the fixture now posts into the closed period
  expect(closed).toBe(true);
});

it('keeps the inventory GL equal to the own-stock ledger after the full flow (rule 5)', async () => {
  await glEqualsLedger();
});
