import PgBoss from 'pg-boss';
import QRCode from 'qrcode';
import { inflateSync } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { databaseUrl, env } from '../../../config/env';
import { companyToday } from '../../../core/dates';
import { logger } from '../../../core/logger';
import { db } from '../../../db/client';
import { runSeed } from '../../../db/seed/run';
import { registerFbrJobs } from '../../../jobs/fbr.job';
import { arCustomer, arGet, arGetPdf, arPatch, arPost, arProductFixture, arSign, assertArOk,
  postArFixtureInvoice, type ArProductFixture } from '../../../test/ar-delivery-fixtures';
import { FbrSubmissionError, MockFbrClient, PralFbrClient, fbrRuntime, type FbrPayload } from '../fbr-client';
import { forDocument } from '../fbr.repo';
import { dueFbr, runFbrSubmission } from '../fbr.service';

const mock = new MockFbrClient();
const runtime = { mode: 'sandbox', client: mock } as const;
const queuePath = '/fin/fbr-submissions';
let product: ArProductFixture;
let customer: string;

beforeAll(async () => {
  fbrRuntime.mode = runtime.mode;
  fbrRuntime.client = mock;
  await runSeed({ nodeEnv: 'test' });
  product = await arProductFixture({ price: '10', taxRate: '18' });
  customer = await arCustomer('10000');
  assertArOk(await arPatch('sm', `/master/products/${product.productId}`, { hsCode: '3004.9000', fbrUom: 'Numbers, pieces, units' }));
}, 120_000);
afterEach(() => vi.restoreAllMocks());

const submission = (id: string) => forDocument(db, '1', id);
const postInvoice = () => postArFixtureInvoice(customer, product, '2');
const job = (id: string) => ({ id, companyId: '1' });

function pdfEvidence(bytes: Buffer) {
  const raw = bytes.toString('latin1');
  const streams = [...raw.matchAll(/stream\r?\n/g)].flatMap((match) => {
    const start = match.index + match[0].length;
    try { return [inflateSync(bytes.subarray(start, raw.indexOf('endstream', start))).toString('latin1')]; }
    catch { return []; }
  });
  const text = streams.flatMap((stream) => [...stream.matchAll(/\[(.*?)\]\s*TJ/gs)])
    .flatMap((match) => [...match[1]!.matchAll(/<([0-9A-Fa-f]+)>/g)])
    .map((match) => Buffer.from(match[1]!, 'hex').toString('latin1')).join('').replace(/\s+/g, ' ');
  return { text, image: /\/Subtype\s+\/Image\b/.test(raw) };
}

it('queues a posted invoice, dispatches with pg-boss, preserves GL and versions the PDF with the FBR number and QR', async () => {
  const invoice = await postInvoice();
  const pending = (await submission(invoice.id))!;
  expect(pending).toMatchObject({ status: 'PENDING', attempts: 0, request: null });
  expect(await dueFbr(runtime)).toContainEqual(job(pending.id));
  const path = `/fin/sales-invoices/${invoice.id}`;
  const pendingPdf = await arGetPdf('ar', `${path}/pdf`);
  assertArOk(pendingPdf);
  expect(pdfEvidence(pendingPdf.body)).toEqual(expect.objectContaining({ text: expect.stringContaining('FBR submission pending'), image: false }));
  const v1 = invoice.posted.body.pdfVersions[0];
  const glBefore = (await db.execute(sql`SELECT * FROM fin.journal_lines WHERE entry_id = ${invoice.posted.body.journalId} ORDER BY line_no`)).rows;
  const qr = vi.spyOn(QRCode, 'toDataURL');
  const boss = new PgBoss({ connectionString: databaseUrl, schema: 'pgboss_fbr_test' });
  const errors: unknown[] = [];
  boss.on('error', (error) => errors.push(error));
  await boss.start();
  try {
    await registerFbrJobs(boss, runtime);
    await expect.poll(async () => (await submission(invoice.id))?.status, { timeout: 15_000 }).toBe('SUBMITTED');
    await expect.poll(async () => (await arGet('ar', path)).body.pdfVersions?.length, { timeout: 10_000 }).toBe(2);
    const saved = (await submission(invoice.id))!;
    expect(saved).toMatchObject({ attempts: 1, fbrInvoiceNo: expect.stringMatching(/^MOCK-/), response: { mock: true },
      request: { reference: invoice.posted.body.docNo, totals: { net: '20.00', tax: '3.60', gross: '23.60' },
        pral: { items: [{ hsCode: '3004.9000', uoM: 'Numbers, pieces, units', quantity: '2.0000' }] } } });
    expect(qr).toHaveBeenCalledWith(saved.fbrInvoiceNo, expect.anything());
    const pdf = await arGetPdf('ar', `${path}/pdf`);
    assertArOk(pdf);
    expect(pdfEvidence(pdf.body)).toEqual({ text: expect.stringContaining(saved.fbrInvoiceNo!), image: true });
    const archived = await arGetPdf('ar', `${path}/pdf?versionId=${v1.id}`);
    expect(archived.body).toEqual(pendingPdf.body);
    expect((await arGet('ar', path)).body.pdfVersions.map((v: { status: string }) => v.status)).toEqual(['CURRENT', 'SUPERSEDED']);
    expect((await db.execute(sql`SELECT * FROM fin.journal_lines WHERE entry_id = ${invoice.posted.body.journalId} ORDER BY line_no`)).rows).toEqual(glBefore);
    expect(errors).toEqual([]);
  } finally {
    await boss.stop();
  }
}, 35_000);

it('backs off a definite transient rejection and accepts a Finance Manager retry', async () => {
  const invoice = await postInvoice();
  const pending = (await submission(invoice.id))!;
  mock.failNext();
  const start = new Date();
  await runFbrSubmission(job(pending.id), runtime, start);
  expect((await submission(invoice.id))).toMatchObject({ status: 'FAILED', attempts: 1, needsReconciliation: false,
    nextAttemptAt: new Date(start.getTime() + 60_000) });
  await runFbrSubmission(job(pending.id), runtime, new Date(start.getTime() + 1000));
  expect((await submission(invoice.id))?.attempts).toBe(1);
  expect((await arPost('ar', `${queuePath}/${pending.id}/retry`)).status).toBe(403);
  assertArOk(await arPost('fm', `${queuePath}/${pending.id}/retry`));
  await runFbrSubmission(job(pending.id), runtime);
  expect((await submission(invoice.id))).toMatchObject({ status: 'SUBMITTED', attempts: 2, error: null });
  expect((await arPost('fm', `${queuePath}/${pending.id}/retry`)).status).toBe(409);
});

it('does not send an invoice twice under concurrent or repeated worker deliveries', async () => {
  const invoice = await postInvoice();
  const { id } = (await submission(invoice.id))!;
  const submit = vi.spyOn(mock, 'submitInvoice');
  await Promise.all([runFbrSubmission(job(id), runtime), runFbrSubmission(job(id), runtime)]);
  await runFbrSubmission(job(id), runtime);
  expect(submit).toHaveBeenCalledTimes(1);
  expect((await submission(invoice.id))).toMatchObject({ status: 'SUBMITTED', attempts: 1 });
});

it('records missing HS code as a retryable-by-Finance setup failure without affecting the GL', async () => {
  assertArOk(await arPatch('sm', `/master/products/${product.productId}`, { hsCode: null }));
  try {
    const invoice = await postInvoice();
    expect(invoice.posted.body).toMatchObject({ status: 'POSTED', journalId: expect.any(String) });
    const { id } = (await submission(invoice.id))!;
    const submit = vi.spyOn(mock, 'submitInvoice');
    await runFbrSubmission(job(id), runtime);
    expect(submit).not.toHaveBeenCalled();
    expect((await submission(invoice.id))).toMatchObject({ status: 'FAILED', error: expect.stringContaining('Missing HS code'), nextAttemptAt: null });
    const queue = await arGet('fm', `${queuePath}?status=FAILED&from=${companyToday()}&to=${companyToday()}`);
    assertArOk(queue);
    expect(queue.body.items).toContainEqual(expect.objectContaining({ id, docNo: invoice.posted.body.docNo }));
  } finally {
    assertArOk(await arPatch('sm', `/master/products/${product.productId}`, { hsCode: '3004.9000' }));
  }
});

it('posts normally with FBR off and creates no submission', async () => {
  fbrRuntime.mode = 'off';
  try {
    const invoice = await postInvoice();
    expect(invoice.posted.body).toMatchObject({ status: 'POSTED', fbr: null });
    expect(await submission(invoice.id)).toBeUndefined();
    expect(await dueFbr(fbrRuntime)).toEqual([]);
    const queue = await arGet('fm', queuePath);
    expect(queue.body.mode).toBe('off');
  } finally {
    fbrRuntime.mode = 'sandbox';
  }
});

it('keeps ambiguous submissions out of automatic and manual retries', async () => {
  const invoice = await postInvoice();
  const { id } = (await submission(invoice.id))!;
  mock.failNext(new FbrSubmissionError('Remote outcome unknown', 'unknown'));
  await runFbrSubmission(job(id), runtime);
  expect(await submission(invoice.id)).toMatchObject({ status: 'FAILED', attempts: 1, needsReconciliation: true, nextAttemptAt: null });
  expect(await dueFbr(runtime)).not.toContainEqual(job(id));
  expect((await arPost('fm', `${queuePath}/${id}/retry`)).status).toBe(409);
});

it('review of PR #7 (0072): the Finance Manager reconciles an unconfirmed outcome, e-signed; nothing else clears it', async () => {
  const reconcile = (who: 'fm' | 'ar', id: string, body: object) => arPost(who, `${queuePath}/${id}/reconcile`, body, true);
  // PRAL accepted it after all: the number found in PRAL is recorded, no second HTTP call, the GL is untouched.
  const accepted = await postInvoice();
  const a = (await submission(accepted.id))!;
  mock.failNext(new FbrSubmissionError('Remote outcome unknown', 'unknown'));
  await runFbrSubmission(job(a.id), runtime);
  const glBefore = (await db.execute(sql`SELECT * FROM fin.journal_lines WHERE entry_id = ${accepted.posted.body.journalId} ORDER BY line_no`)).rows;
  expect((await reconcile('ar', a.id, { outcome: 'ACCEPTED', fbrInvoiceNo: 'PRAL-123', ...arSign('REVIEWED') })).status).toBe(403);
  expect((await reconcile('fm', a.id, { outcome: 'ACCEPTED', fbrInvoiceNo: 'PRAL-123', ...arSign('APPROVED') })).status).toBe(400);
  expect((await reconcile('fm', a.id, { outcome: 'ACCEPTED', fbrInvoiceNo: 'bad number!', ...arSign('REVIEWED') })).status).toBe(400);
  // The database refuses to clear the flag without the signature.
  await expect(db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.user_id', '1', true), set_config('app.company_id', '1', true)`);
    await tx.execute(sql`UPDATE fin.fbr_submissions SET needs_reconciliation = false WHERE id = ${a.id}`);
  })).rejects.toThrow(/ESIGN_FAILED/);
  const submit = vi.spyOn(mock, 'submitInvoice');
  const done = await reconcile('fm', a.id, { outcome: 'ACCEPTED', fbrInvoiceNo: 'PRAL-123', ...arSign('REVIEWED') });
  assertArOk(done);
  expect(done.body).toMatchObject({ status: 'SUBMITTED', fbrInvoiceNo: 'PRAL-123', needsReconciliation: false });
  await runFbrSubmission(job(a.id), runtime);
  expect(submit).not.toHaveBeenCalled();
  expect((await db.execute(sql`SELECT * FROM fin.journal_lines WHERE entry_id = ${accepted.posted.body.journalId} ORDER BY line_no`)).rows).toEqual(glBefore);
  expect((await reconcile('fm', a.id, { outcome: 'NOT_RECEIVED', ...arSign('REVIEWED') })).status).toBe(409);
  // PRAL has no record: it is sent once more.
  const lost = await postInvoice();
  const b = (await submission(lost.id))!;
  mock.failNext(new FbrSubmissionError('Remote outcome unknown', 'unknown'));
  await runFbrSubmission(job(b.id), runtime);
  // The same FBR number is never recorded twice.
  expect((await reconcile('fm', b.id, { outcome: 'ACCEPTED', fbrInvoiceNo: 'PRAL-123', ...arSign('REVIEWED') })).status).toBe(409);
  const resend = await reconcile('fm', b.id, { outcome: 'NOT_RECEIVED', ...arSign('REVIEWED') });
  expect(resend.body).toMatchObject({ status: 'PENDING', needsReconciliation: false });
  submit.mockClear();
  await runFbrSubmission(job(b.id), runtime);
  await runFbrSubmission(job(b.id), runtime);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(await submission(lost.id)).toMatchObject({ status: 'SUBMITTED', attempts: 2 });
});

it('queues approved credit notes and submits them against the original FBR number', async () => {
  const invoice = await postInvoice();
  const original = (await submission(invoice.id))!;
  await runFbrSubmission(job(original.id), runtime);
  const originalNo = (await submission(invoice.id))!.fbrInvoiceNo;
  const returned = await arPost('wm', `/sales/deliveries/${invoice.deliveryId}/returns`, {
    pickId: invoice.pickId, locationId: product.returned, qty: '1', reason: 'Returned pack',
  }, true);
  assertArOk(returned, 201);
  const credit = await arPost('ar', '/fin/credit-notes', {
    invoiceId: invoice.id, date: companyToday(), reason: 'Returned pack',
    lines: [{ kind: 'RETURN', invoiceLineId: invoice.posted.body.invoiceLines[0].id, returnReceiptId: returned.body.id, qty: '1' }],
  });
  assertArOk(credit, 201);
  const submitted = await arPost('ar', `/fin/credit-notes/${credit.body.id}/submit`, {}, true);
  assertArOk(submitted);
  const approval = `/core/approvals/${submitted.body.approvedRequestId}/approve`;
  assertArOk(await arPost('sm', approval, arSign()));
  expect(await submission(credit.body.id)).toBeUndefined();
  assertArOk(await arPost('fm', approval, arSign()));
  const pending = (await submission(credit.body.id))!;
  expect(pending.status).toBe('PENDING');
  await runFbrSubmission(job(pending.id), runtime);
  const sent = (await submission(credit.body.id))!;
  expect(sent).toMatchObject({ status: 'SUBMITTED', request: { pral: { invoiceRefNo: originalNo } } });
  const pdf = await arGetPdf('ar', `/fin/credit-notes/${credit.body.id}/pdf`);
  assertArOk(pdf);
  expect(pdfEvidence(pdf.body)).toEqual({ text: expect.stringContaining(sent.fbrInvoiceNo!), image: true });
});

it('redacts an echoed token from persisted payload evidence, audit and logs', async () => {
  const token = 'synthetic-fbr-test-credential-only';
  const old = env.FBR_TOKEN;
  Object.assign(env, { FBR_TOKEN: token });
  const warn = vi.spyOn(logger, 'warn');
  const error = vi.spyOn(logger, 'error');
  try {
    const invoice = await postInvoice();
    const { id } = (await submission(invoice.id))!;
    mock.failNext(new FbrSubmissionError(`Rejected header Bearer ${token}`, 'rejected', {
      Authorization: `Bearer ${token}`, nested: { echoed: token, accessToken: token },
    }));
    await runFbrSubmission(job(id), runtime);
    expect(await submission(invoice.id)).toMatchObject({ status: 'FAILED', response: { nested: { echoed: '[redacted]' } } });
    const audit = (await db.execute(sql`SELECT * FROM core.audit_log WHERE table_name = 'fin.fbr_submissions'`)).rows;
    const history = (await db.execute(sql`SELECT * FROM core.status_history WHERE entity_table = 'fin.fbr_submissions' AND entity_id = ${id}`)).rows;
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify([await submission(invoice.id), audit, history, warn.mock.calls, error.mock.calls])).not.toContain(token);
  } finally {
    Object.assign(env, { FBR_TOKEN: old });
  }
});

it('sends the token only as a bearer header and sanitizes the PRAL JSON response', async () => {
  const token = 'synthetic-fbr-http-test-credential';
  const transport = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
    invoiceNumber: 'PRAL-100', validationResponse: { statusCode: '00', status: 'Valid' },
    token, nested: [`echo ${token}`],
  })));
  const client = new PralFbrClient('https://example.invalid/post', token, 1000, transport);
  const payload: FbrPayload = { reference: 'SI-TEST', seller: { ntn: '', strn: '' },
    buyer: { ntn: null, strn: null, cnic: null }, totals: { net: '0.01', tax: '0.00', gross: '0.01' },
    pral: { items: [{ valueSalesExcludingST: '90071992547409.91', quantity: '2.0000' }] } };
  const result = await client.submitInvoice(payload);
  const options = transport.mock.calls[0]![1]!;
  expect(options.headers).toMatchObject({ Authorization: `Bearer ${token}` });
  expect(options.redirect).toBe('error');
  expect(options.body).toContain('"valueSalesExcludingST":90071992547409.91');
  expect(options.body).not.toContain(token);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(result).toMatchObject({ fbrInvoiceNo: 'PRAL-100', raw: { nested: ['echo [redacted]'] } });
});
