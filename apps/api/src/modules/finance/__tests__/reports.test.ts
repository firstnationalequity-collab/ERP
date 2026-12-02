import { Decimal } from 'decimal.js';
import { beforeAll, expect, it } from 'vitest';
import type { FinanceReport, FinanceReportResult } from '@albert/shared';
import { companyToday } from '../../../core/dates';
import { runSeed } from '../../../db/seed/run';
import { arCustomer, arGet, arPost, arProductFixture, assertArOk, postArFixtureInvoice, type ArProductFixture } from '../../../test/ar-delivery-fixtures';

const today = companyToday();
let product: ArProductFixture;
let invoiceId: string;

beforeAll(async () => {
  await runSeed({ nodeEnv: 'test' });
  product = await arProductFixture({ price: '10', taxRate: '18' });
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
