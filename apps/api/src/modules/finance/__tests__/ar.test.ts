import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { databaseUrl } from '../../../config/env';
import { companyToday } from '../../../core/dates';
import { runSeed } from '../../../db/seed/run';
import { arCustomer, arGet, arOrder, arPost, arProductFixture, arSign, assertArOk, postArFixtureInvoice, type ArProductFixture } from '../../../test/ar-delivery-fixtures';

const client = new pg.Client({ connectionString: databaseUrl });
const today = companyToday();
let product: ArProductFixture;
let bankAccountId: string;

beforeAll(async () => {
  await client.connect();
  await runSeed({ nodeEnv: 'test' });
  product = await arProductFixture({ price: '10', taxRate: '18' });
  const banks = await arGet('ar', '/fin/receipt-banks');
  assertArOk(banks);
  bankAccountId = String(banks.body[0].id);
}, 120_000);

afterAll(async () => { await client.end(); });

it('uses the posted sales invoice in the credit check and settles dispatch AR with bank and customer WHT', async () => {
  const customerId = await arCustomer('300');
  const invoice = await postArFixtureInvoice(customerId, product, '20');
  expect(invoice.posted.body).toMatchObject({ docNo: 'SI-2627-00001', status: 'POSTED', total: '236.00', dueDate: '2026-12-30',
    invoiceLines: [{ sourcePrice: '10.000000', net: '200.00', tax: '36.00', batches: [{ batchNo: product.lotNo }] }] });

  const order = await arOrder(customerId, product, '8');
  const held = await arPost('se', `/sales/orders/${order.id}/confirm`);
  assertArOk(held);
  expect(held.body).toMatchObject({ status: 'ON_CREDIT_HOLD',
    creditCheck: { openAr: '236.00', unbilledOrders: '0.00', orderAmount: '80.00', exposure: '316.00', excess: '16.00' } });
  const proposal = await arGet('ar', `/fin/receipt-proposal?customerId=${customerId}`);
  assertArOk(proposal);
  expect(proposal.body).toMatchObject([{ id: invoice.id, open: '236.00' }]);
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId, bankReference: 'AR-TEST-WHT', date: today, amount: '226', whtAmount: '10',
    allocations: [{ invoiceId: invoice.id, amount: '236' }],
  });
  assertArOk(receipt, 201);
  const received = await arPost('ar', `/fin/customer-receipts/${receipt.body.id}/post`, {}, true);
  assertArOk(received);
  expect(received.body).toMatchObject({ docNo: 'CR-2627-00001', total: '236.00', advance: '0.00', status: 'POSTED' });
  const ledger = await arGet('fm', `/fin/customer-ledger?customerId=${customerId}`);
  assertArOk(ledger);
  expect(ledger.body).toMatchObject({ total: '0.00', rows: [
    { debit: '236.00', credit: '0.00', balance: '236.00' },
    { debit: '0.00', credit: '236.00', balance: '0.00' },
  ] });
  const ageing = await arGet('fm', `/fin/ar-ageing?customerId=${customerId}`);
  assertArOk(ageing);
  expect(ageing.body).toMatchObject({ rows: [], advances: [] });
  const exposure = await arGet('fm', `/sales/orders/${order.id}/credit-exposure`);
  assertArOk(exposure);
  expect(exposure.body).toMatchObject({ openAr: '0.00', exposure: '80.00' });
  assertArOk(await arPost('fm', `/core/approvals/${held.body.approvalId}/approve`, arSign()));
  expect((await arGet('se', `/sales/orders/${order.id}`)).body.status).toBe('CONFIRMED');

  const { rows: postings } = await client.query(
    `SELECT e.event,a.code,l.debit,l.credit,l.customer_id::text FROM fin.journal_entries e
     JOIN fin.journal_lines l ON l.entry_id=e.id JOIN fin.accounts a ON a.id=l.account_id
     WHERE e.id=ANY($1::bigint[]) ORDER BY e.id,l.line_no`, [[invoice.posted.body.journalId, received.body.journalId]],
  );
  expect(postings).toEqual([
    { event: 'SALES_INVOICE', code: '1210', debit: '236.00', credit: '0.00', customer_id: customerId },
    { event: 'SALES_INVOICE', code: '4100', debit: '0.00', credit: '200.00', customer_id: null },
    { event: 'SALES_INVOICE', code: '2210', debit: '0.00', credit: '36.00', customer_id: null },
    { event: 'CUSTOMER_RECEIPT', code: '1120', debit: '226.00', credit: '0.00', customer_id: null },
    { event: 'CUSTOMER_RECEIPT', code: '1210', debit: '0.00', credit: '236.00', customer_id: customerId },
    { event: 'CUSTOMER_RECEIPT', code: '1220', debit: '10.00', credit: '0.00', customer_id: customerId },
  ]);
  const { rows } = await client.query(`SELECT
    (SELECT coalesce(sum(value),0)::numeric(18,2)::text FROM inv.stock_movements) AS ledger,
    (SELECT coalesce(sum(l.debit-l.credit),0)::numeric(18,2)::text FROM fin.journal_lines l JOIN fin.accounts a ON a.id=l.account_id
     JOIN fin.journal_entries e ON e.id=l.entry_id WHERE a.code='1310' AND e.status IN ('POSTED','REVERSED')) AS gl`);
  expect(rows[0]?.gl).toBe(rows[0]?.ledger);
});
