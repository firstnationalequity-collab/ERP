import ExcelJS from 'exceljs';
import request from 'supertest';
import { beforeAll, expect, it } from 'vitest';
import { createApp } from '../app';
import { runSeed } from '../db/seed/run';
import { createTestUser, TEST_PASSWORD } from '../test/factories';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { arCustomer, arGet, arPut, arPost, arProductFixture, arSign, assertArOk } from '../test/ar-delivery-fixtures';
import { TEST_TODAY } from '../test/clock';
import { withTransaction, systemContext } from '../db/client';
import { glEqualsLedger } from '../test/gl-ledger';

const app = createApp();
const base = '/api/v1/core/data-import';
let token: string;
let adminToken: string;
const auth = () => `Bearer ${token}`;

beforeAll(async () => {
  await runSeed({ nodeEnv: 'test' });
  for (const [username, role] of [['import_warehouse', 'WAREHOUSE_MANAGER'], ['import_admin', 'SYSTEM_ADMIN']] as const) {
    await createTestUser({ username, roleCodes: [role] });
    const login = await request(app).post('/api/v1/core/auth/login').send({ username, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    if (role === 'WAREHOUSE_MANAGER') token = login.body.accessToken;
    else adminToken = login.body.accessToken;
  }
});

async function units(rows: unknown[][]) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  sheet.addRow(['code', 'name']);
  sheet.addRows(rows);
  workbook.addWorksheet('Help').addRow(['Test']);
  return { fileName: 'units.xlsx', file: Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64') };
}

async function openingInvoices(partyId: string, legacyNo: string, outstanding = '750.00') {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  sheet.addRow(['partyId', 'legacyInvoiceNo', 'invoiceDate', 'dueDate', 'originalPkr', 'outstandingPkr']);
  sheet.addRow([partyId, legacyNo, '2026-10-30', '2026-11-14', '1100.00', outstanding]);
  return { fileName: 'opening-invoices.xlsx', file: Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64') };
}

async function openingStock(itemId: string, locationId: string, status: string, evidenceId?: string) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Data');
  sheet.addRow(['itemId', 'locationId', 'lotNo', 'status', 'qty', 'unitCost', 'mfrBatchNo', 'manufacturer', 'mfgDate',
    'expiryDate', 'retestDate', 'assayPct', 'waterPct', 'evidenceId', 'ownerCustomerId']);
  sheet.addRow([itemId, locationId, `LEGACY-${status}`, status, '24', '10.25', 'OLD-BATCH-1', null, '2026-10-30', '2027-10-31', null,
    null, null, evidenceId ?? null]);
  return { fileName: 'opening-stock.xlsx', file: Buffer.from(await workbook.xlsx.writeBuffer()).toString('base64') };
}
const check = (body: object) => request(app).post(`${base}/UNITS/dry-run`).set('Authorization', auth()).send(body);
const run = (body: object) => request(app).post(`${base}/UNITS/import`).set('Authorization', auth()).send(body);
async function exists(code: string) {
  return (await db.execute(sql`SELECT id FROM master.uoms WHERE code=${code}`)).rows.length > 0;
}

it('downloads an Excel template with headers, an example and a help sheet', async () => {
  const response = await request(app).get(`${base}/UNITS/template`).set('Authorization', auth()).buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });
  expect(response.status).toBe(200);
  const bytes = Buffer.from(response.body as Buffer);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  expect(workbook.getWorksheet('Data')?.getCell('A1').value).toBe('code');
  expect(workbook.getWorksheet('Data')?.getCell('A2').value).toBe('PCS');
  expect(workbook.getWorksheet('Help')?.rowCount).toBeGreaterThan(1);
});

it('reports individual invalid rows without leaving master data or a successful dry run', async () => {
  const response = await check(await units([['BOX123', 'Box'], ['BAD CODE', 'Wrong code'], ['MISSING']]));
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ checkId: null, rowCount: 3, errors: [
    { row: 3, code: 'VALIDATION_FAILED' }, { row: 4, code: 'VALIDATION_FAILED' },
  ] });
  expect(await exists('BOX123')).toBe(false);
});

it('refuses formulas and invalid workbooks before a dry run can authorize an import', async () => {
  const formula = await check(await units([['FORMULA', { formula: '1+1', result: 2 }]]));
  expect(formula.status).toBe(200);
  expect(formula.body).toMatchObject({ checkId: null, errors: [{ row: 2, code: 'VALIDATION_FAILED' }] });
  expect(await exists('FORMULA')).toBe(false);

  const invalid = await check({ fileName: 'invalid.xlsx', file: Buffer.from('Invalid workbook').toString('base64') });
  expect(invalid.status).toBe(400);
  expect(invalid.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
});

it('revalidates a successful dry run and rolls back earlier rows if a later row becomes invalid', async () => {
  const body = await units([['EARLY', 'Earlier row'], ['LATER', 'Later row']]);
  const preview = await check(body);
  expect(preview.status).toBe(200);
  expect(preview.body).toMatchObject({ errors: [], checkId: expect.any(String) });
  expect(await exists('EARLY')).toBe(false);
  const conflicting = await request(app).post('/api/v1/master/uoms').set('Authorization', auth()).send({ code: 'LATER', name: 'Already added' });
  expect(conflicting.status).toBe(201);
  const commit = await run({ ...body, checkId: preview.body.checkId });
  expect(commit.body).toMatchObject({ error: { details: { errors: [{ row: 3 }] } } });
  expect(commit.status).toBe(400);
  expect(await exists('EARLY')).toBe(false);
});

it('checks file identity, logs a successful import, and refuses an identical workbook even under a new name', async () => {
  const body = await units([['SIGNED', 'Imported unit']]);
  const preview = await check(body);
  expect(preview.status).toBe(200);
  const changed = await units([['CHANGED', 'Changed after dry run']]);
  expect((await run({ ...changed, checkId: preview.body.checkId })).status).toBe(400);
  expect(await exists('CHANGED')).toBe(false);
  expect((await run({ ...body, checkId: preview.body.checkId })).status).toBe(201);
  expect(await exists('SIGNED')).toBe(true);
  expect((await check({ ...body, fileName: 'renamed.xlsx' })).status).toBe(409);
  const log = await request(app).get(`${base}/log`).set('Authorization', auth());
  expect(log.body).toEqual(expect.arrayContaining([expect.objectContaining({
    fileName: 'units.xlsx', sha256: preview.body.sha256, rowCount: 1, createdBy: expect.any(String), createdAt: expect.any(String),
  })]));
  const admin = await request(app).post(`${base}/UNITS/dry-run`).set('Authorization', `Bearer ${adminToken}`).send(await units([['NOADMIN', 'Refused']]));
  expect(admin.status).toBe(403);
});

it('preserves a historical customer balance, posts only AR and equity, and settles it through a receipt', async () => {
  const customerId = await arCustomer('1000');
  const body = await openingInvoices(customerId, 'LEGACY-SI-1');
  const path = '/core/data-import/OPENING_CUSTOMER_INVOICES';
  expect((await arPost('fm', `${path}/dry-run`, body)).status).toBe(400);
  const setting = await arPut('fm', '/core/settings/fin.opening_date', { value: TEST_TODAY, reason: 'Set verified go-live date' });
  assertArOk(setting);
  expect((await arPost('ar', `${path}/dry-run`, body)).status).toBe(403);
  const invalid = await arPost('fm', `${path}/dry-run`, await openingInvoices(customerId, 'LEGACY-SI-2', '1200.00'));
  expect(invalid.body).toMatchObject({ checkId: null, errors: [{ row: 2 }] });
  const check = await arPost('fm', `${path}/dry-run`, body);
  assertArOk(check);
  expect(check.body).toMatchObject({ checkId: expect.any(String), errors: [] });
  const imported = await arPost('fm', `${path}/import`, { ...body, checkId: check.body.checkId }, true);
  assertArOk(imported, 201);
  const { rows } = await db.execute<{ id: string; origin: string; legacy_original_pkr: string }>(sql`
    SELECT id::text,origin,legacy_original_pkr::text FROM fin.ar_documents WHERE legacy_invoice_no='LEGACY-SI-1'`);
  expect(rows).toMatchObject([{ origin: 'OPENING', legacy_original_pkr: '1100.00' }]);
  const invoiceId = rows[0]!.id;
  expect((await arGet('ar', `/fin/sales-invoices/${invoiceId}/pdf`)).status).toBe(404);
  await expect(db.execute(sql`INSERT INTO fin.fbr_submissions (document_id,mode,connector,status)
    VALUES (${invoiceId},'sandbox','PRAL','PENDING')`)).rejects.toThrow(/opening invoices have no ERP invoice PDF or FBR submission/i);
  const postings = await db.execute(sql`
    SELECT a.code,l.debit::text,l.credit::text FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
      JOIN fin.accounts a ON a.id=l.account_id WHERE j.event='OPENING_AR' AND j.source_id=${invoiceId} ORDER BY a.code`);
  expect(postings.rows).toEqual([{ code: '1210', debit: '750.00', credit: '0.00' }, { code: '3900', debit: '0.00', credit: '750.00' }]);
  const proposal = await arGet('ar', `/fin/receipt-proposal?customerId=${customerId}`);
  expect(proposal.body).toMatchObject([{ id: invoiceId, dueDate: '2026-11-14', open: '750.00' }]);
  const banks = await arGet('ar', '/fin/receipt-banks');
  const receipt = await arPost('ar', '/fin/customer-receipts', {
    customerId, bankAccountId: banks.body[0].id, bankReference: 'OPEN-001', date: TEST_TODAY,
    amount: '750.00', whtAmount: '0.00', allocations: [{ invoiceId, amount: '750.00' }],
  });
  assertArOk(receipt, 201);
  assertArOk(await arPost('ar', `/fin/customer-receipts/${receipt.body.id}/post`, {}, true));
  const ageing = await arGet('fm', `/fin/ar-ageing?customerId=${customerId}`);
  expect(ageing.body.rows).toEqual([]);
  const signed = arSign('REVERSED');
  const used = await arPost('fm', `/fin/sales-invoices/${invoiceId}/reverse`, signed, true);
  expect(used.body.error.code).toBe('IN_USE');
  const reversal = await arPost('fm', `/fin/customer-receipts/${receipt.body.id}/reverse`, signed, true);
  assertArOk(reversal);
  assertArOk(await arPost('fm', `/fin/sales-invoices/${invoiceId}/reverse`, signed, true));
});

it('refuses opening invoice edits and PDF issuance, and reverses an unused payable with a Finance e-signature', async () => {
  const vendorId = await withTransaction(systemContext('Test opening vendor master'), async (tx) => {
    const [vendor] = (await tx.execute<{ id: string }>(sql`INSERT INTO master.vendors(code,name,ntn, country, currency,status)
      VALUES ('OPEN-LEGACY','Opening vendor','1234567','PK','PKR','ACTIVE') RETURNING id::text`)).rows;
    await tx.execute(sql`INSERT INTO core.status_history(entity_table,entity_id,to_status,actor_id)
      VALUES ('master.vendors',${vendor!.id},'ACTIVE',1)`);
    return vendor!.id;
  });
  const body = await openingInvoices(vendorId, 'LEGACY-VI-1');
  const path = '/core/data-import/OPENING_VENDOR_INVOICES';
  const check = await arPost('fm', `${path}/dry-run`, body);
  assertArOk(check);
  expect(check.body).toMatchObject({ checkId: expect.any(String), errors: [] });
  assertArOk(await arPost('fm', `${path}/import`, { ...body, checkId: check.body.checkId }, true), 201);
  const { rows } = await db.execute<{ id: string; origin: string; legacy_original_pkr: string }>(sql`
    SELECT id::text,origin,legacy_original_pkr::text FROM purch.vendor_invoices WHERE vendor_invoice_no='LEGACY-VI-1'`);
  expect(rows).toMatchObject([{ origin: 'OPENING', legacy_original_pkr: '1100.00' }]);
  const id = rows[0]!.id;
  const postings = await db.execute(sql`
    SELECT a.code,l.debit::text,l.credit::text FROM fin.journal_entries j JOIN fin.journal_lines l ON l.entry_id=j.id
      JOIN fin.accounts a ON a.id=l.account_id WHERE j.event='OPENING_AP' AND j.source_id=${id} ORDER BY a.code`);
  expect(postings.rows).toEqual([{ code: '2110', debit: '0.00', credit: '750.00' }, { code: '3900', debit: '750.00', credit: '0.00' }]);
  await expect(db.execute(sql`UPDATE purch.vendor_invoices SET legacy_original_pkr=750 WHERE id=${id}`)).rejects.toThrow(/RECORD_LOCKED/);
  const open = await arGet('fm', `/purch/vendors/${vendorId}/open-invoices`);
  assertArOk(open);
  expect(open.body.invoices ?? open.body).toEqual(expect.arrayContaining([expect.objectContaining({ dueDate: '2026-11-14' })]));
  const ageing = await arGet('fm', `/purch/ap-ageing?vendorId=${vendorId}`);
  assertArOk(ageing);
  expect(ageing.body.totals.total).toBe('750.00');
  const ledger = await arGet('fm', `/purch/vendors/${vendorId}/ledger`);
  assertArOk(ledger);
  expect(ledger.body).toMatchObject({ closing: '750.00', lines: [{ sourceType: 'OPENING_AP', sourceId: id, credit: '750.00' }] });
  await createTestUser({ username: 'opening_ap', roleCodes: ['AP_OFFICER'] });
  const login = await request(app).post('/api/v1/core/auth/login').send({ username: 'opening_ap', password: TEST_PASSWORD });
  assertArOk(login);
  const ap = `Bearer ${login.body.accessToken as string}`;
  const allocated = await request(app).post('/api/v1/purch/vendor-payments').set('Authorization', ap)
    .send({ vendorId, paymentDate: TEST_TODAY, allocations: [{ invoiceId: id, amount: '750' }] });
  assertArOk(allocated, 201);
  expect((await arPost('fm', `/purch/vendor-invoices/${id}/reverse`, arSign('REVERSED'), true)).body.error.code).toBe('IN_USE');
  assertArOk(await request(app).post(`/api/v1/purch/vendor-payments/${allocated.body.id}/cancel`).set('Authorization', ap)
    .set('Idempotency-Key', 'cancel-opening-payment').send({ reason: 'Cancel the opening payment test draft' }));
  const reversed = await arPost('fm', `/purch/vendor-invoices/${id}/reverse`, arSign('REVERSED'), true);
  assertArOk(reversed);
  expect(reversed.body.status).toBe('REVERSED');
  expect((await db.execute(sql`SELECT id FROM fin.journal_entries WHERE source_type='OPENING_AP' AND source_id=${id}
    AND reversal_of IS NOT NULL AND status='POSTED'`)).rows).toHaveLength(1);
});

it('reconciles opening stock to GL and refuses legacy release without evidence or independent QA', async () => {
  const fixture = await arProductFixture({ price: '10', taxRate: '18' });
  const baseStock = `${base}/OPENING_STOCK`;
  const finance = { username: 'ar_flow_fm', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Reviewed opening values' };
  const admin = `Bearer ${adminToken}`;
  const checkStock = (body: object) => request(app).post(`${baseStock}/dry-run`).set('Authorization', auth()).send(body);
  const commit = (body: object, key: string) => request(app).post(`${baseStock}/import`).set('Authorization', auth())
    .set('Idempotency-Key', key).send(body);
  const quarantine = await openingStock(fixture.itemId, fixture.ready, 'QUARANTINE');
  const preview = await checkStock(quarantine);
  expect(preview.body).toMatchObject({ checkId: expect.any(String), errors: [] });
  expect((await commit({ ...quarantine, checkId: preview.body.checkId }, 'stock-no-finance')).body.error.code).toBe('WITNESS_REQUIRED');
  assertArOk(await commit({ ...quarantine, checkId: preview.body.checkId, authorization: { finance } }, 'stock-valid-finance'), 201);
  const missing = await checkStock(await openingStock(fixture.itemId, fixture.ready, 'RELEASED'));
  expect(missing.body).toMatchObject({ checkId: null, errors: [{ row: 2 }] });
  const evidence = await request(app).post('/api/v1/core/attachments/core.companies/1').set('Authorization', admin)
    .set('Content-Type', 'application/pdf').set('X-File-Name', 'legacy-batch.pdf').send(Buffer.from('%PDF-1.4\nlegacy test record'));
  assertArOk(evidence, 201);
  const released = await openingStock(fixture.itemId, fixture.ready, 'RELEASED', String(evidence.body.id));
  const releaseCheck = await checkStock(released);
  expect(releaseCheck.body).toMatchObject({ checkId: expect.any(String), errors: [] });
  const unsigned = await commit({ ...released, checkId: releaseCheck.body.checkId, authorization: { finance } }, 'stock-release-unsigned');
  expect(unsigned.body.error.details.errors).toMatchObject([{ row: 2, code: 'WITNESS_REQUIRED' }]);
  await createTestUser({ username: 'opening_quality', roleCodes: ['QA_MANAGER'] });
  const qa = { ...finance, username: 'opening_quality', reason: 'Verified legacy closure and release' };
  assertArOk(await commit({ ...released, checkId: releaseCheck.body.checkId, authorization: { finance, qa } }, 'stock-release-signed'), 201);
  expect((await db.execute(sql`SELECT status,legacy_evidence_id::text FROM inv.lots WHERE lot_no='LEGACY-RELEASED'`)).rows)
    .toEqual([{ status: 'RELEASED', legacy_evidence_id: String(evidence.body.id) }]);
  await glEqualsLedger();
});

// Review of PR #11: the dry run belongs to its user; the go-live date is fixed after the first opening import;
// an opening invoice exists only inside its import; a legacy APPROVED material lot needs an independent QC signature.
it('binds a dry run to the user who ran it and fixes the go-live date after the first opening import', async () => {
  const customerId = await arCustomer('3000');
  const body = await openingInvoices(customerId, 'LEGACY-BOUND');
  const path = '/core/data-import/OPENING_CUSTOMER_INVOICES';
  const check = await arPost('fm', `${path}/dry-run`, body);
  assertArOk(check);
  await createTestUser({ username: 'import_fm2', roleCodes: ['FINANCE_MANAGER'] });
  const login = await request(app).post('/api/v1/core/auth/login').send({ username: 'import_fm2', password: TEST_PASSWORD });
  assertArOk(login);
  const other = await request(app).post(`/api/v1${path}/import`).set('Authorization', `Bearer ${login.body.accessToken as string}`)
    .set('Idempotency-Key', 'bound-dry-run').send({ ...body, checkId: check.body.checkId });
  expect({ status: other.status, code: other.body.error?.code }).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
  const moved = await arPut('fm', '/core/settings/fin.opening_date', { value: '2026-11-29', reason: 'Try to move the go-live date' });
  expect({ status: moved.status, code: moved.body.error?.code }).toEqual({ status: 409, code: 'RECORD_LOCKED' });
});

it('refuses an opening invoice written outside its import transaction (database)', async () => {
  const customerId = await arCustomer('3100');
  await expect(withTransaction(systemContext('Direct opening invoice'), (tx) => tx.execute(sql`
    INSERT INTO fin.ar_documents (doc_no, kind, status, customer_id, doc_date, total, origin, opening_import_id, legacy_invoice_no, legacy_original_pkr)
    VALUES ('DIRECT-OPEN', 'SALES_INVOICE', 'DRAFT', ${customerId}, ${TEST_TODAY}, 10, 'OPENING',
      (SELECT id FROM core.data_import_runs WHERE kind = 'OPENING_CUSTOMER_INVOICES' ORDER BY id LIMIT 1), 'DIRECT', 10)`)))
    .rejects.toThrow(/must belong to this import transaction/);
});

it('carries a legacy APPROVED material lot only with evidence and an independent QC signature', async () => {
  const [material] = (await db.execute<{ itemId: string; locationId: string }>(sql`
    SELECT l.item_id::text AS "itemId", b.location_id::text AS "locationId" FROM inv.stock_balances b
      JOIN inv.lots l ON l.id = b.lot_id JOIN master.items i ON i.id = l.item_id
     WHERE i.type = 'RM' AND i.status = 'ACTIVE' AND l.owner_type = 'OWN' ORDER BY l.id LIMIT 1`)).rows;
  if (!material) throw new Error('No RM lot in stock to take the item and location from');
  const evidence = await request(app).post('/api/v1/core/attachments/core.companies/1').set('Authorization', `Bearer ${adminToken}`)
    .set('Content-Type', 'application/pdf').set('X-File-Name', 'legacy-coa.pdf').send(Buffer.from('%PDF-1.4\nlegacy QC record'));
  assertArOk(evidence, 201);
  const body = await openingStock(material.itemId, material.locationId, 'APPROVED', String(evidence.body.id));
  const stock = `${base}/OPENING_STOCK`;
  const preview = await request(app).post(`${stock}/dry-run`).set('Authorization', auth()).send(body);
  expect(preview.body).toMatchObject({ checkId: expect.any(String), errors: [] });
  const commit = (authorization: object, key: string) => request(app).post(`${stock}/import`).set('Authorization', auth())
    .set('Idempotency-Key', key).send({ ...body, checkId: preview.body.checkId, authorization });
  const finance = { username: 'ar_flow_fm', password: TEST_PASSWORD, meaning: 'APPROVED', reason: 'Reviewed opening values' };
  const qa = { ...finance, username: 'opening_quality', reason: 'QA is not QC' };
  await createTestUser({ username: 'opening_qc', roleCodes: ['QC_MANAGER'] });
  const qc = { ...finance, username: 'opening_qc', reason: 'Verified the legacy CoA' };
  const qaOnly = await commit({ finance, qa }, 'stock-approved-qa-only');
  expect(qaOnly.body.error.details.errors).toMatchObject([{ row: 2, code: 'WITNESS_REQUIRED' }]);
  expect((await commit({ finance, qc: finance }, 'stock-approved-same-person')).body.error.code).toBe('SEGREGATION_OF_DUTIES');
  assertArOk(await commit({ finance, qc }, 'stock-approved-qc'), 201);
  expect((await db.execute(sql`SELECT status FROM inv.lots WHERE lot_no = 'LEGACY-APPROVED'`)).rows).toEqual([{ status: 'APPROVED' }]);
  await glEqualsLedger();
});

it('refuses opening import once the configured go-live period is closed', async () => {
  const customerId = await arCustomer('5000');
  const body = await openingInvoices(customerId, 'LEGACY-CLOSED');
  const path = '/core/data-import/OPENING_CUSTOMER_INVOICES';
  const ready = await arPost('fm', `${path}/dry-run`, body);
  assertArOk(ready);
  const periods = await arGet('fm', '/core/fiscal-periods');
  assertArOk(periods);
  const periodsThroughGoLive = (periods.body as { id: string; startDate: string; endDate: string }[]).filter((p) => p.startDate <= TEST_TODAY)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  for (const period of periodsThroughGoLive) {
    assertArOk(await arPost('fm', `/core/fiscal-periods/${period.id}/close`, { reason: 'Closed test fiscal period' }));
  }
  const check = await arPost('fm', `${path}/dry-run`, body);
  expect(check.body.error.code).toBe('PERIOD_CLOSED');
  const post = await arPost('fm', `${path}/import`, { ...body, checkId: ready.body.checkId }, true);
  expect(post.body.error.code).toBe('PERIOD_CLOSED');
});
