import pg from 'pg';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { databaseUrl, env } from '../../../config/env';
import { TEST_PASSWORD } from '../../../test/factories';
import { glEqualsLedger } from '../../../test/gl-ledger';
import { addDays, companyToday, setTestToday } from '../../../core/dates';
import { resetTestToday } from '../../../test/clock';
import { runSeed } from '../../../db/seed/run';
import { arCustomer, arDelivery, arDispatchDelivery, arDispatchSign, arGet, arOrder, arPatch, arPost, arPut, arProductFixture, arSign, assertArOk, postArFixtureInvoice, type ArProductFixture } from '../../../test/ar-delivery-fixtures';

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

it('reports posted sales revenue, COGS, output tax and customer withholding with the posting-period filter', async () => {
  const window = `?from=${today}&to=${today}`;
  const gl = await client.query<{ revenue: string; cogs: string; output_tax: string; wht: string }>(`
    SELECT coalesce(sum(l.credit-l.debit) FILTER(WHERE a.code='4100'),0)::text AS revenue,
      coalesce(sum(l.debit-l.credit) FILTER(WHERE a.code='5100'),0)::text AS cogs,
      coalesce(sum(l.credit-l.debit) FILTER(WHERE a.code='2210'),0)::text AS output_tax,
      coalesce(sum(l.debit-l.credit) FILTER(WHERE a.code='1220'),0)::text AS wht
    FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id JOIN fin.accounts a ON a.id=l.account_id
    WHERE j.entry_date=$1::date AND j.status IN ('POSTED','REVERSED')`, [today]);
  const expected = gl.rows[0]!;
  expect(expected.revenue).toBe('200.00');
  expect(expected.cogs).not.toBe('0.00');
  for (const dimension of ['customer', 'product']) {
    const report = await arGet('fm', `/department-reports/profit-by-${dimension}${window}`);
    assertArOk(report);
    expect(report.body.rows).toEqual(expect.arrayContaining([expect.objectContaining({
      key: 'summary', cells: expect.objectContaining({ revenue: expected.revenue, cogs: expected.cogs }),
    })]));
  }
  const tax = await arGet('fm', `/department-reports/sales-tax${window}`);
  assertArOk(tax);
  expect(tax.body.rows).toMatchObject([{ cells: { source: 'SI-2627-00001', direction: 'Output', net: '200.00', tax: expected.output_tax } }]);
  const wht = await arGet('fm', `/department-reports/wht${window}`);
  assertArOk(wht);
  expect(wht.body.rows).toMatchObject([{ cells: { source: 'CR-2627-00001', direction: 'Deducted by customer', tax: expected.wht } }]);
  const before = await arGet('fm', `/department-reports/sales-tax?from=${addDays(today, -1)}&to=${addDays(today, -1)}`);
  assertArOk(before);
  expect(before.body.rows).toEqual([]);
  expect((await arGet('se', `/department-reports/profit-by-customer${window}`)).status).toBe(403);
  expect((await arGet('se', `/department-reports/sales-tax${window}`)).status).toBe(403);
});

it('separates open quantities and on-time, incomplete and late orders on the sales reports', async () => {
  const customer = await arCustomer('10000');
  const due = today;
  const earlyDue = addDays(today, -1);
  const afterDue = addDays(today, 1);
  const complete = await arDelivery(customer, product, '2', true, { requestedDeliveryDate: due });
  const partial = await arDelivery(customer, product, '2', true, { orderQty: '4', requestedDeliveryDate: due });
  const late = await arDelivery(customer, product, '2', false, { requestedDeliveryDate: due });
  setTestToday(afterDue);
  try { await arDispatchDelivery(late.deliveryId); } finally { resetTestToday(); }
  const draft = await arOrder(customer, product, '2', due);
  const range = `?from=${earlyDue}&to=${afterDue}`;
  const book = await arGet('se', `/department-reports/order-book${range}`);
  assertArOk(book);
  const open = book.body.rows as { source: { id: string }; cells: { outstanding: string; delivered: string } }[];
  expect(open.find((row) => row.source.id === partial.orderId)?.cells).toMatchObject({ outstanding: '2.0000', delivered: '2.0000' });
  expect(open.some((row) => [complete.orderId, draft.id, late.orderId].includes(row.source.id))).toBe(false);
  const delivery = await arGet('se', `/department-reports/otif${range}`);
  assertArOk(delivery);
  const detail = delivery.body.rows as { source?: { id: string }; cells: { result: string } }[];
  expect(detail.find((row) => row.source?.id === complete.orderId)?.cells.result).toBe('On time in full');
  expect(detail.find((row) => row.source?.id === partial.orderId)?.cells.result).toBe('Incomplete');
  expect(detail.find((row) => row.source?.id === late.orderId)?.cells.result).toBe('Late');
  expect(detail.some((row) => row.source?.id === draft.id)).toBe(false);
  expect((await arGet('se', `/department-reports/otif?from=${due}&to=${earlyDue}`)).status).toBe(400);
});

function assertRefused(response: Awaited<ReturnType<typeof arPost>>, status: number, code: string) {
  expect({ status: response.status, error: response.body.error }).toMatchObject({ status, error: { code } });
}

it('refuses undispatched and already invoiced delivery lines, and releases a reversed line for rebilling', async () => {
  const customerId = await arCustomer('10000');
  const draftDelivery = await arDelivery(customerId, product, '3', false);
  const dispatched = await arDelivery(customerId, product, '4');
  const make = (lineId: string) => arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [lineId] });
  assertRefused(await make(draftDelivery.lineId), 400, 'VALIDATION_FAILED');
  const created = await make(dispatched.lineId);
  assertArOk(created, 201);
  assertRefused(await make(dispatched.lineId), 409, 'ALREADY_EXISTS');
  assertArOk(await arPost('ar', `/fin/sales-invoices/${created.body.id}/post`, {}, true));
  assertRefused(await make(dispatched.lineId), 409, 'ALREADY_EXISTS');
  assertArOk(await arPost('fm', `/fin/sales-invoices/${created.body.id}/reverse`, arSign('REVERSED'), true));
  assertArOk(await make(dispatched.lineId), 201);
});

it('refuses posting while the product tax rate is unconfirmed', async () => {
  const customerId = await arCustomer('10000');
  const placeholder = await arProductFixture({ price: '10', taxRate: '18', placeholder: true, priceCustomerId: customerId });
  const shipped = await arDelivery(customerId, placeholder, '10');
  const invoice = await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [shipped.lineId] });
  assertArOk(invoice, 201);
  const id = String(invoice.body.id);
  assertRefused(await arPost('ar', `/fin/sales-invoices/${id}/post`, {}, true), 422, 'TAX_RATE_NOT_CONFIRMED');
  expect((await arGet('ar', `/fin/sales-invoices/${id}`)).body).toMatchObject({ status: 'DRAFT', journalId: null });
  assertArOk(await arPatch('fm', `/master/tax-codes/${placeholder.taxId}`, { isPlaceholder: false }));
  assertArOk(await arPost('ar', `/fin/sales-invoices/${id}/post`, {}, true));
});

it('credits only returned quantities with independent Sales and Finance approval and reverses the credit', async () => {
  const customerId = await arCustomer('10000');
  const invoice = await postArFixtureInvoice(customerId, product, '10');
  const returned = await arPost('wm', `/sales/deliveries/${invoice.deliveryId}/returns`, {
    pickId: invoice.pickId, locationId: product.returned, qty: '2', reason: 'Customer returned stock',
  }, true);
  assertArOk(returned, 201);
  const input = (qty: string) => ({
    invoiceId: invoice.id, date: today, reason: 'Credit returned product',
    lines: [{ kind: 'RETURN', invoiceLineId: invoice.posted.body.invoiceLines[0].id, returnReceiptId: returned.body.id, qty }],
  });
  assertRefused(await arPost('arsm', '/fin/credit-notes', input('2.0001')), 422, 'RETURN_EXCEEDS_DISPATCH');
  const credit = await arPost('arsm', '/fin/credit-notes', input('2'));
  assertArOk(credit, 201);
  expect(credit.body).toMatchObject({ status: 'DRAFT', total: '23.60', creditLines: [{ qty: '2.0000', net: '20.00', tax: '3.60' }] });
  assertRefused(await arPost('arsm', '/fin/credit-notes', input('1')), 422, 'RETURN_EXCEEDS_DISPATCH');
  const submitted = await arPost('arsm', `/fin/credit-notes/${credit.body.id}/submit`, {}, true);
  assertArOk(submitted);
  const path = `/core/approvals/${submitted.body.approvedRequestId}/approve`;
  assertRefused(await arPost('arsm', path, arSign()), 403, 'SEGREGATION_OF_DUTIES');
  assertArOk(await arPost('sm', path, arSign()));
  expect((await arGet('ar', `/fin/credit-notes/${credit.body.id}`)).body).toMatchObject({ status: 'PENDING_APPROVAL', journalId: null });
  assertArOk(await arPost('fm', path, arSign()));
  const posted = await arGet('ar', `/fin/credit-notes/${credit.body.id}`);
  expect(posted.body).toMatchObject({ status: 'POSTED' });
  const { rows } = await client.query(`SELECT a.code,l.debit,l.credit FROM fin.journal_lines l
    JOIN fin.accounts a ON a.id=l.account_id WHERE l.entry_id=$1 ORDER BY l.line_no`, [posted.body.journalId]);
  expect(rows).toEqual([
    { code: '1210', debit: '0.00', credit: '23.60' },
    { code: '4100', debit: '20.00', credit: '0.00' },
    { code: '2210', debit: '3.60', credit: '0.00' },
  ]);
  assertRefused(await arPost('fm', `/fin/sales-invoices/${invoice.id}/reverse`, arSign('REVERSED'), true), 409, 'IN_USE');
  assertArOk(await arPost('fm', `/fin/credit-notes/${credit.body.id}/reverse`, arSign('REVERSED'), true));
  expect((await arGet('ar', `/fin/sales-invoices/${invoice.id}`)).body.open).toBe('118.00');
});

it('refuses receipt allocation beyond open AR and settled-invoice reversal, then reopens AR on a bounced receipt', async () => {
  const customerId = await arCustomer('10000');
  const invoice = await postArFixtureInvoice(customerId, product, '10');
  const receiptInput = (amount: string, allocation: string) => ({
    customerId, bankAccountId, bankReference: 'BOUNCED-AR-TEST', date: today, amount, whtAmount: '0',
    allocations: [{ invoiceId: invoice.id, amount: allocation }],
  });
  assertRefused(await arPost('ar', '/fin/customer-receipts', receiptInput('120','118.01')), 422, 'AR_ALLOCATION_EXCEEDS_OPEN');
  const create = await arPost('ar', '/fin/customer-receipts', receiptInput('120','118'));
  assertArOk(create, 201);
  const posted = await arPost('ar', `/fin/customer-receipts/${create.body.id}/post`, {}, true);
  assertArOk(posted);
  expect(posted.body).toMatchObject({ status: 'POSTED', advance: '2.00' });
  assertRefused(await arPost('fm', `/fin/sales-invoices/${invoice.id}/reverse`, arSign('REVERSED'), true), 409, 'IN_USE');
  const advanced = await arGet('fm', `/fin/ar-ageing?customerId=${customerId}`);
  expect(advanced.body).toMatchObject({ rows: [], advances: [{ customerId, amount: '2.00' }] });
  assertArOk(await arPost('fm', `/fin/customer-receipts/${create.body.id}/reverse`, arSign('REVERSED'), true));
  expect((await arGet('ar', `/fin/sales-invoices/${invoice.id}`)).body.open).toBe('118.00');
  expect((await arGet('fm', `/fin/customer-ledger?customerId=${customerId}`)).body.total).toBe('118.00');
});

it('re-checks the MRP on invoice lines: a lower MRP recorded after dispatch stops posting and new invoices', async () => {
  const customerId = await arCustomer('10000');
  const capped = await arProductFixture({ price: '10', taxRate: '18', priceCustomerId: customerId });
  const first = await arDelivery(customerId, capped, '5');
  const second = await arDelivery(customerId, capped, '5');
  const draft = await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [first.lineId] });
  assertArOk(draft, 201);
  await arGet('qa', '/fin/sales-invoices'); // creates the QA Manager who countersigns the MRP
  assertArOk(await arPost('sm', `/master/products/${capped.productId}/mrps`, {
    uomId: capped.uomId, mrp: '9', effectiveFrom: today, notificationRef: 'SRO 1(I)/2026', reason: 'DRAP notification',
    countersign: { username: 'ar_flow_qa', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Checked against the SRO' },
  }), 201);
  assertRefused(await arPost('ar', `/fin/sales-invoices/${draft.body.id}/post`, {}, true), 422, 'PRICE_ABOVE_MRP');
  expect((await arGet('ar', `/fin/sales-invoices/${draft.body.id}`)).body).toMatchObject({ status: 'DRAFT', journalId: null });
  assertRefused(await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [second.lineId] }), 422, 'PRICE_ABOVE_MRP');
});

it('bills toll conversion at the sales-order price and adds the recorded Albert material cost with the configured margin', async () => {
  // Review 03-12-2026: conversion = qty × the order's unit price (PKR 1 per unit × 1,000 = 1,000), the same amount the
  // sales order and its credit check carry; the order is fully billed afterwards, so no unbilled exposure remains.
  const customerId = await arCustomer('2000', true);
  const tollProduct = await arProductFixture({ price: '1', taxRate: '18', qty: '1000', tollCustomerId: customerId, albertMaterialCost: '101' });
  assertArOk(await arPut('admin', '/core/settings/fin.toll_material_margin_pct', { value: '10', reason: 'AR test margin' }));
  const invoice = await postArFixtureInvoice(customerId, tollProduct, '1000');
  expect(invoice.posted.body).toMatchObject({ kind: 'TOLL_INVOICE', total: '1309.80',
    invoiceLines: [{ net: '1110.00', tax: '199.80', tollMaterials: [{ batchNo: tollProduct.lotNo, cost: '100.00', charge: '110.00' }] }] });
  const order = await arGet('se', `/sales/orders/${invoice.orderId}`);
  assertArOk(order);
  expect(order.body.totalAmount).toBe('1000.00');
  // Limit 2,000: open AR 1,309.80 + nothing unbilled + 1.00 passes; counting the billed order again would hold it.
  const next = await arOrder(customerId, tollProduct, '1');
  const confirmed = await arPost('se', `/sales/orders/${next.id}/confirm`);
  assertArOk(confirmed);
  expect(confirmed.body).toMatchObject({ status: 'CONFIRMED',
    creditCheck: { openAr: '1309.80', unbilledOrders: '0.00', orderAmount: '1.00' } });
  const { rows } = await client.query(`SELECT a.code,l.credit FROM fin.journal_lines l JOIN fin.accounts a ON a.id=l.account_id
    WHERE l.entry_id=$1 AND l.credit>0 ORDER BY l.line_no`, [invoice.posted.body.journalId]);
  expect(rows).toEqual([{ code: '4200', credit: '1110.00' }, { code: '2210', credit: '199.80' }]);

  // A re-released toll return lot (<batch>-R1) dispatched again is billed against its original closed batch
  // (review 03-12-2026: it was looked up as batch "<batch>-R1" and refused BATCH_NOT_CLOSED).
  const returned = await arPost('wm', `/sales/deliveries/${invoice.deliveryId}/returns`, {
    pickId: invoice.pickId, locationId: tollProduct.returned, qty: '100', reason: 'Customer returned stock',
  }, true);
  assertArOk(returned, 201);
  assertArOk(await arPost('qa', `/qa/return-lots/${returned.body.lotId}/release`, arSign('RELEASED'), true));
  const again = await arOrder(customerId, tollProduct, '100');
  const againConfirmed = await arPost('se', `/sales/orders/${again.id}/confirm`);
  assertArOk(againConfirmed);
  expect(againConfirmed.body.status).toBe('CONFIRMED');
  const redelivery = await arPost('sk', '/sales/deliveries', { orderId: again.id, lines: [{ orderLineId: String(againConfirmed.body.lines[0].id), qty: '100' }] });
  assertArOk(redelivery, 201);
  const tollLineId = String(redelivery.body.lines[0].id);
  assertArOk(await arPost('sk', `/sales/deliveries/${redelivery.body.id}/pick`, {
    picks: [{ lineId: tollLineId, lotId: String(returned.body.lotId), locationId: tollProduct.returned, qty: '100' }],
    reason: 'Re-dispatch the assessed return',
  }));
  assertArOk(await arPost('wm', `/sales/deliveries/${redelivery.body.id}/dispatch`, arDispatchSign(), true));

  // Own products and toll conversion never share an invoice.
  const own = await arDelivery(customerId, product, '1');
  assertRefused(await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [own.lineId, tollLineId] }), 400, 'VALIDATION_FAILED');
  const rebill = await arPost('ar', '/fin/sales-invoices', { customerId, date: today, deliveryLineIds: [tollLineId] });
  assertArOk(rebill, 201);
  expect(rebill.body).toMatchObject({ kind: 'TOLL_INVOICE', invoiceLines: [{
    net: '111.00', batches: [{ lotNo: `${tollProduct.lotNo}-R1`, batchNo: tollProduct.lotNo }],
    tollMaterials: [{ batchNo: tollProduct.lotNo, cost: '10.00', charge: '11.00' }],
  }] });
});

it('downloads the posted invoice by checksum and refuses a corrupted file', async () => {
  const customerId = await arCustomer('10000');
  const invoice = await postArFixtureInvoice(customerId, product, '2');
  const path = `/fin/sales-invoices/${invoice.id}/pdf`;
  const response = await arGet('ar', path);
  assertArOk(response);
  expect(response.headers['content-type']).toContain('application/pdf');
  const { rows } = await client.query<{ storage_key: string }>(`SELECT storage_key FROM core.attachments WHERE record_table='fin.ar_documents' AND record_id=$1`, [invoice.id]);
  const filename = resolve(env.STORAGE_DIR, rows[0]!.storage_key);
  const original = await readFile(filename);
  expect(createHash('sha256').update(original).digest('hex')).toBe(invoice.posted.body.checksum);
  try {
    await writeFile(filename, Buffer.from('Tampered invoice PDF'));
    assertRefused(await arGet('ar', path), 500, 'FILE_INTEGRITY_FAILED');
  } finally { await writeFile(filename, original); }
});

it('refuses a price credit above its line, an unmapped receipt bank, allocations to another customer or a later invoice, and reversal without the Finance key', async () => {
  const customerId = await arCustomer('10000');
  const other = await arCustomer('10000');
  const invoice = await postArFixtureInvoice(customerId, product, '10'); // net 100.00 + tax 18.00
  const lineId = invoice.posted.body.invoiceLines[0].id;
  const price = (amount: string) => arPost('arsm', '/fin/credit-notes', {
    invoiceId: invoice.id, date: today, reason: 'Price adjustment', lines: [{ kind: 'PRICE', invoiceLineId: lineId, amount }],
  });
  assertRefused(await price('100.01'), 400, 'VALIDATION_FAILED');
  assertArOk(await price('60'), 201);
  assertRefused(await price('40.01'), 400, 'VALIDATION_FAILED'); // cumulative with the open draft
  assertArOk(await price('40'), 201);

  const cash = (await client.query<{ id: string }>(`SELECT id FROM fin.accounts WHERE code='1110'`)).rows[0]!.id;
  const receipt = (over: Record<string, unknown>) => arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId, bankReference: 'REFUSALS', date: today, amount: '10', whtAmount: '0',
    allocations: [{ invoiceId: invoice.id, amount: '10' }], ...over,
  });
  assertRefused(await receipt({ bankAccountId: cash }), 400, 'VALIDATION_FAILED');
  assertRefused(await receipt({ customerId: other }), 400, 'VALIDATION_FAILED');
  assertRefused(await receipt({ date: addDays(today, -1) }), 400, 'VALIDATION_FAILED');

  assertRefused(await arPost('ar', `/fin/sales-invoices/${invoice.id}/reverse`, arSign('REVERSED'), true), 403, 'FORBIDDEN');
  assertRefused(await arPost('arsm', `/fin/sales-invoices/${invoice.id}/reverse`, arSign('REVERSED'), true), 403, 'FORBIDDEN');
  expect((await arGet('ar', `/fin/sales-invoices/${invoice.id}`)).body).toMatchObject({ status: 'POSTED', open: '118.00' });
});

it('keeps the inventory GL equal to the own-stock ledger after every AR flow above (rule 5)', async () => {
  await glEqualsLedger();
});
