import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { ArStatus, type ArKind, type CreateArCredit, type CreateArInvoice, type CreateArReceipt, type ESignRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { cleanFileName, registerAttachmentTarget, storeGeneratedFile } from '../../core/attachments/attachments.service';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { addDays, companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { getSetting } from '../../core/settings/app-settings.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { lotsByIds, money } from '../../engines/inventory';
import { postJournal, reverseJournal, type JournalLineInput } from '../../engines/posting';
import { checkMrp } from '../masters/catalog.service';
import { purchTaxCodes } from '../masters/purch-refs.service';
import { matchingSalesCustomers, salesCustomers, salesProducts, type SalesCustomerRef } from '../masters/sales-refs.service';
import { billableBatches } from '../production/ar-refs.service';
import { invoiceDeliveryLines, invoicePicks, invoiceReturns, lockCustomerCredit } from '../sales/ar-refs.service';
import type { InvoiceBatch, TollMaterial } from '../../db/schema/ar';
import { downloadArPdf, pdfManifest, recordInitialPdf, renderArDocument } from './ar-pdf-versions.service';
import { documentSubmission, enqueueFbr } from './fbr.service';
import * as repo from './ar.repo';
import { CREDIT_THRESHOLD, TOLL_MARGIN } from './ar.settings';

const TABLE = 'fin.ar_documents';
export const invoiceKinds = ['SALES_INVOICE', 'TOLL_INVOICE'] satisfies ArKind[];
export const INVOICE = 'fin.invoice.manage';
export const RECEIPT = 'fin.receipt.manage';
const APPROVE = 'fin.credit_note.approve';
export const reverseKeys = {
  SALES_INVOICE: 'fin.invoice.reverse', TOLL_INVOICE: 'fin.invoice.reverse',
  CREDIT_NOTE: 'fin.credit_note.reverse', CUSTOMER_RECEIPT: 'fin.receipt.reverse',
} as const;

const invoiceMoves = defineTransitions<ArStatus>({
  entityTable: TABLE, statuses: ArStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: INVOICE },
    { from: 'DRAFT', to: 'POSTED', permission: INVOICE },
    { from: 'DRAFT', to: 'CANCELLED', permission: INVOICE, reasonRequired: true },
    { from: 'POSTED', to: 'REVERSED', permission: reverseKeys.SALES_INVOICE, esign: ['REVERSED'], reasonRequired: true },
  ],
});
const creditMoves = defineTransitions<ArStatus>({
  entityTable: TABLE, statuses: invoiceMoves.statuses,
  moves: [
    { from: null, to: 'DRAFT', permission: INVOICE },
    { from: 'DRAFT', to: 'PENDING_APPROVAL', permission: INVOICE },
    { from: 'PENDING_APPROVAL', to: 'DRAFT', permission: APPROVE, reasonRequired: true },
    { from: 'PENDING_APPROVAL', to: 'POSTED', permission: APPROVE },
    { from: 'DRAFT', to: 'CANCELLED', permission: INVOICE, reasonRequired: true },
    { from: 'POSTED', to: 'REVERSED', permission: reverseKeys.CREDIT_NOTE, esign: ['REVERSED'], reasonRequired: true },
  ],
});
const receiptMoves = defineTransitions<ArStatus>({
  entityTable: TABLE, statuses: invoiceMoves.statuses,
  moves: [
    { from: null, to: 'DRAFT', permission: RECEIPT },
    { from: 'DRAFT', to: 'POSTED', permission: RECEIPT },
    { from: 'DRAFT', to: 'CANCELLED', permission: RECEIPT, reasonRequired: true },
    { from: 'POSTED', to: 'REVERSED', permission: reverseKeys.CUSTOMER_RECEIPT, esign: ['REVERSED'], reasonRequired: true },
  ],
});
const movesFor = (kind: ArKind) => kind === 'CREDIT_NOTE' ? creditMoves : kind === 'CUSTOMER_RECEIPT' ? receiptMoves : invoiceMoves;
const isInvoice = (doc: repo.ArRow) => doc.kind === 'SALES_INVOICE' || doc.kind === 'TOLL_INVOICE';
const total = (values: (string | Decimal)[]) => values.reduce<Decimal>((sum, value) => sum.plus(value), new Decimal(0));
const round = (value: Decimal) => new Decimal(money(value));
const kindAccount = (kind: ArKind) => kind === 'TOLL_INVOICE' ? 'CONVERSION_REVENUE' as const : 'SALES_REVENUE' as const;

registerAttachmentTarget(TABLE, { readPermission: 'fin.view', writePermission: INVOICE, exists: repo.exists, gmp: false });

async function customerOf(q: Queryable, auth: AuthContext, id: string) {
  const customer = (await salesCustomers(q, auth.companyId, [id])).get(id);
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found');
  return customer;
}
async function docOf(q: Queryable, auth: AuthContext, id: string, kinds: readonly ArKind[], lock = false) {
  const doc = await repo.document(q, auth.companyId, id, lock);
  if (!doc || !kinds.includes(doc.kind)) throw new AppError('NOT_FOUND', 'Receivables document not found');
  return doc;
}
async function lockDoc(tx: Tx, auth: AuthContext, id: string, kinds: readonly ArKind[]) {
  const existing = await docOf(tx, auth, id, kinds);
  await lockCustomerCredit(tx, existing.customerId);
  return docOf(tx, auth, id, kinds, true);
}
function state(doc: repo.ArRow, status: ArStatus) {
  if (doc.status !== status) throw new AppError('INVALID_TRANSITION', `${doc.docNo} must be ${status}`);
}
function documentDate(date: string) {
  if (date > companyToday()) throw new AppError('VALIDATION_FAILED', 'Document date cannot be in the future');
}

export async function list(auth: AuthContext, kinds: ArKind[], query: { search?: string; postedOnly?: boolean }) {
  const customerIds = query.search ? await matchingSalesCustomers(db, auth.companyId, query.search) : [];
  const rows = await repo.documents(db, auth.companyId, kinds, { ...query, customerIds });
  const customers = await salesCustomers(db, auth.companyId, rows.map((d) => d.customerId));
  return rows.map((row) => ({ ...row, customerName: customers.get(row.customerId)?.name }));
}

export async function detail(auth: AuthContext, id: string, kinds: readonly ArKind[]) {
  const doc = await docOf(db, auth, id, kinds);
  const invoices = isInvoice(doc) ? await repo.invoiceLines(db, id) : [];
  const products = await salesProducts(db, auth.companyId, invoices.map((line) => line.itemId));
  const returns = await invoiceReturns(db, auth.companyId, invoices.map((line) => line.deliveryLineId));
  const allocations = doc.kind === 'CUSTOMER_RECEIPT' ? await repo.allocations(db, id) : [];
  return {
    ...doc, customerName: (await customerOf(db, auth, doc.customerId)).name,
    fbr: doc.kind === 'CUSTOMER_RECEIPT' ? null : await documentSubmission(db, auth.companyId, id),
    pdfVersions: doc.kind === 'CUSTOMER_RECEIPT' ? [] : await pdfManifest(auth, id),
    invoiceLines: invoices.map((line) => ({ ...line, product: products.get(line.itemId)?.name, returns: returns.filter((r) => r.deliveryLineId === line.deliveryLineId) })),
    creditLines: doc.kind === 'CREDIT_NOTE' ? await repo.creditLines(db, id) : [],
    allocations,
    open: isInvoice(doc) && doc.status === 'POSTED' ? await repo.openAmount(db, id, companyToday()) : null,
    advance: doc.kind === 'CUSTOMER_RECEIPT' ? money(new Decimal(doc.total).minus(total(allocations.map((a) => a.amount)))) : null,
  };
}
export async function invoiceSources(auth: AuthContext, customerId: string) {
  await customerOf(db, auth, customerId);
  const sources = await invoiceDeliveryLines(db, auth.companyId, customerId);
  const billed = new Set((await repo.billedDeliveries(db, sources.map((row) => row.id))).map((r) => r.id));
  const products = await salesProducts(db, auth.companyId, sources.map((row) => row.itemId));
  return sources.filter((row) => !billed.has(row.id)).map((row) => ({ ...row, product: products.get(row.itemId)?.name }));
}

async function buildInvoice(tx: Tx, auth: AuthContext, customer: SalesCustomerRef, request: CreateArInvoice) {
  const sources = await invoiceDeliveryLines(tx, auth.companyId, request.customerId, request.deliveryLineIds, true);
  if (sources.length !== request.deliveryLineIds.length) throw new AppError('VALIDATION_FAILED', 'Each selected line must be a dispatched delivery of this customer');
  const used = await repo.billedDeliveries(tx, request.deliveryLineIds);
  if (used.length) throw new AppError('ALREADY_EXISTS', 'A selected delivery line is already invoiced', { deliveryLineId: used[0]!.id });
  const toll = sources[0]!.ownerCustomerId !== null;
  if (sources.some((row) => row.ownerCustomerId !== (toll ? customer.id : null)) || (toll && !customer.isTollCustomer)) {
    throw new AppError('VALIDATION_FAILED', 'Create separate invoices for own products and toll conversion');
  }
  const products = await salesProducts(tx, auth.companyId, sources.map((row) => row.itemId));
  const taxCodes = await purchTaxCodes(tx, auth.companyId, [...products.values()].flatMap((row) => row.taxCodeId ? [row.taxCodeId] : []));
  const picks = await invoicePicks(tx, auth.companyId, request.deliveryLineIds);
  const lots = await lotsByIds(tx, auth.companyId, picks.map((pick) => pick.lotId));
  // A re-released customer-return lot (<lot>-R<n>) belongs to the batch of its original lot (review 03-12-2026).
  const parents = await lotsByIds(tx, auth.companyId, [...lots.values()].flatMap((lot) => lot.parentLotId ? [lot.parentLotId] : []));
  const batches = new Map<string, InvoiceBatch[]>();
  for (const pick of picks) {
    const lot = lots.get(pick.lotId);
    if (!lot) throw new AppError('VALIDATION_FAILED', 'The delivered lot record is missing');
    const origin = lot.parentLotId ? parents.get(lot.parentLotId) ?? lot : lot;
    const rows = batches.get(pick.lineId) ?? [];
    rows.push({ lotNo: lot.lotNo, batchNo: origin.mfrBatchNo ?? origin.lotNo, qty: pick.qty });
    batches.set(pick.lineId, rows);
  }
  const closedBatches = new Map((toll ? await billableBatches(tx, auth.companyId, [...new Set([...batches.values()].flat().map((row) => row.batchNo))]) : [])
    .map((batch) => [batch.batchNo, batch]));
  const margin = toll ? new Decimal(await getSetting<string>(tx, auth.companyId, TOLL_MARGIN)).div(100).plus(1) : new Decimal(1);

  const lines = [];
  for (const origin of sources) {
    const product = products.get(origin.itemId);
    const tax = product?.taxCodeId ? taxCodes.get(product.taxCodeId) : undefined;
    if (!tax || !tax.isActive || tax.kind !== 'SALES_TAX') throw new AppError('VALIDATION_FAILED', 'The product needs an active sales tax code', { itemId: origin.itemId });
    const batchRows = batches.get(origin.id) ?? [];
    if (!batchRows.length) throw new AppError('INVALID_TRANSITION', 'A dispatched line must have recorded picks');
    const materialCharges: TollMaterial[] = [];
    if (toll) {
      for (const batchNo of new Set(batchRows.map((b) => b.batchNo))) {
        const batch = closedBatches.get(batchNo);
        if (!batch) throw new AppError('BATCH_NOT_CLOSED', 'Toll invoicing requires the closed production batch', { batchNo });
        const portion = total(batchRows.filter((row) => row.batchNo === batchNo).map((row) => row.qty)).div(batch.outputQty);
        for (const material of batch.materials) {
          const cost = material.cost.times(portion);
          if (!cost.gt(0)) continue;
          materialCharges.push({ batchNo, itemId: material.itemId, name: material.name, cost: money(cost), charge: money(cost.times(margin)) });
        }
      }
    }
    // Own and toll lines bill qty × the sales-order unit price, the same basis as the order amount and its
    // credit exposure (review 03-12-2026: the "per 1,000" basis is the quotation cost sheet's, not the price's).
    const conversion = new Decimal(origin.qty).times(origin.unitPrice).times(origin.exchangeRate);
    const net = round(round(conversion).plus(total(materialCharges.map((m) => m.charge))));
    if (!net.gt(0)) throw new AppError('VALIDATION_FAILED', 'The invoiced amount must be positive');
    if (!toll) await checkMrp(tx, { ...origin, unitPrice: new Decimal(origin.unitPrice).times(origin.exchangeRate).toFixed(6),
      currency: 'PKR', from: request.date, to: request.date });
    lines.push({
      deliveryLineId: origin.id, itemId: origin.itemId, taxCodeId: tax.id, taxRate: tax.rate,
      qty: origin.qty, baseQty: origin.baseQty, sourcePrice: origin.unitPrice, sourceCurrency: origin.currency, exchangeRate: origin.exchangeRate,
      net: money(net), tax: money(net.times(tax.rate).div(100)), batches: batchRows, tollMaterials: materialCharges,
    });
  }
  return { kind: toll ? 'TOLL_INVOICE' as const : 'SALES_INVOICE' as const, lines };
}

export async function createInvoice(auth: AuthContext, input: CreateArInvoice) {
  documentDate(input.date);
  const id = await withTransaction(txContext(auth), async (tx) => {
    await lockCustomerCredit(tx, input.customerId);
    const customer = await customerOf(tx, auth, input.customerId);
    const draft = await buildInvoice(tx, auth, customer, input);
    const doc = await repo.insertDocument(tx, {
      docNo: await nextDocNo(tx, 'SALES_INVOICE', input.date), kind: draft.kind, status: 'DRAFT',
      customerId: customer.id, docDate: input.date, dueDate: addDays(input.date, customer.paymentTermsDays),
      total: money(total(draft.lines.flatMap((line) => [line.net, line.tax]))),
    });
    await recordInitialStatus(tx, invoiceMoves, { entityId: doc.id, actor: auth, to: 'DRAFT' });
    await repo.insertInvoiceLines(tx, draft.lines.map((line) => ({ ...line, documentId: doc.id })));
    return doc.id;
  });
  return detail(auth, id, invoiceKinds);
}

export async function postInvoice(auth: AuthContext, id: string) {
  await withTransaction(txContext(auth), async (tx) => {
    const doc = await lockDoc(tx, auth, id, invoiceKinds);
    state(doc, 'DRAFT');
    const lines = await repo.invoiceLines(tx, id);
    const sources = await invoiceDeliveryLines(tx, auth.companyId, doc.customerId, lines.map((line) => line.deliveryLineId));
    const products = await salesProducts(tx, auth.companyId, lines.map((line) => line.itemId));
    const codes = await purchTaxCodes(tx, auth.companyId, lines.flatMap((line) => line.taxCodeId ? [line.taxCodeId] : []));
    if (!lines.length || lines.length !== sources.length) throw new AppError('INVALID_TRANSITION', 'Invoice requires dispatched delivery evidence');
    for (const line of lines) {
      const code = line.taxCodeId ? codes.get(line.taxCodeId) : undefined;
      if (!code || !code.isActive || code.isPlaceholder || code.kind !== 'SALES_TAX') {
        throw new AppError('TAX_RATE_NOT_CONFIRMED', 'Finance must confirm the sales tax rate before posting', { taxCodeId: line.taxCodeId });
      }
      if (code.id !== products.get(line.itemId)?.taxCodeId || !new Decimal(code.rate).eq(line.taxRate)) {
        throw new AppError('VALIDATION_FAILED', 'The product tax code or rate changed. Cancel this draft and create a new invoice');
      }
    }
    if (doc.kind === 'SALES_INVOICE') {
      for (const origin of sources) await checkMrp(tx, { ...origin, currency: 'PKR',
        unitPrice: new Decimal(origin.unitPrice).times(origin.exchangeRate).toFixed(6), from: doc.docDate, to: doc.docDate });
    }
    const journalLines: JournalLineInput[] = [{ role: 'ACCOUNTS_RECEIVABLE', debit: doc.total, customerId: doc.customerId }];
    for (const line of lines) {
      journalLines.push({ role: kindAccount(doc.kind), credit: line.net });
      if (new Decimal(line.tax).gt(0)) journalLines.push({ role: 'OUTPUT_TAX', credit: line.tax, taxCodeId: line.taxCodeId! });
    }
    const journal = await postJournal(tx, auth, { event: doc.kind, sourceType: doc.kind, sourceId: id,
      date: doc.docDate, narration: doc.docNo, lines: journalLines });
    const pdf = await renderArDocument(tx, doc, null);
    const name = cleanFileName(`${doc.docNo}.pdf`);
    const checksum = createHash('sha256').update(pdf).digest('hex');
    await transition(tx, invoiceMoves, { entityId: id, actor: auth, to: 'POSTED',
      alsoSet: { journal_id: journal.id, file_name: name, checksum } });
    const attachment = await storeGeneratedFile(tx, { recordTable: TABLE, recordId: id, fileName: name, bytes: pdf, contentType: 'application/pdf', description: doc.docNo });
    await recordInitialPdf(tx, auth, doc, { fileName: name, attachmentId: attachment.id, sha256: attachment.sha256 });
    await enqueueFbr(tx, auth, id);
  });
  return detail(auth, id, invoiceKinds);
}

export function invoicePdf(auth: AuthContext, id: string, versionId?: string) {
  return downloadArPdf(auth, id, invoiceKinds, versionId);
}

export function creditPdf(auth: AuthContext, id: string, versionId?: string) {
  return downloadArPdf(auth, id, ['CREDIT_NOTE'], versionId);
}

export async function createCredit(auth: AuthContext, input: CreateArCredit) {
  documentDate(input.date);
  const id = await withTransaction(txContext(auth, input.reason), async (tx) => {
    const invoice = await lockDoc(tx, auth, input.invoiceId, invoiceKinds);
    state(invoice, 'POSTED');
    if (input.date < invoice.docDate) throw new AppError('VALIDATION_FAILED', 'A credit cannot predate its invoice');
    const lines = await repo.invoiceLines(tx, invoice.id);
    const returns = await invoiceReturns(tx, auth.companyId, lines.map((line) => line.deliveryLineId));
    const prior: Pick<Awaited<ReturnType<typeof repo.creditLines>>[number], 'invoiceLineId' | 'returnReceiptId' | 'qty' | 'net' | 'tax'>[] = (await repo.creditedLines(tx, invoice.id)).map((record) => record.line);
    const allLines = [];
    for (const req of input.lines) {
      const line = lines.find((entry) => entry.id === req.invoiceLineId);
      if (!line) throw new AppError('VALIDATION_FAILED', 'Choose a line of the posted invoice');
      const priorNet = total(prior.filter((p) => p.invoiceLineId === line.id).map((p) => p.net));
      const priorTax = total(prior.filter((p) => p.invoiceLineId === line.id).map((p) => p.tax));
      let returnedId: string | null = null;
      let qty: string | null = null;
      let net: Decimal;
      if (req.kind === 'RETURN') {
        const returned = returns.find((r) => r.id === req.returnReceiptId && r.deliveryLineId === line.deliveryLineId);
        const usedQty = total(prior.filter((p) => p.returnReceiptId === req.returnReceiptId).flatMap((p) => p.qty ? [p.qty] : []));
        if (!returned || usedQty.plus(req.qty).gt(returned.qty)) throw new AppError('RETURN_EXCEEDS_DISPATCH', 'Credit quantity exceeds the linked return receipt');
        returnedId = returned.id;
        qty = req.qty;
        net = round(new Decimal(line.net).times(req.qty).div(line.baseQty));
      } else {
        net = new Decimal(req.amount);
      }
      if (!net.gt(0) || priorNet.plus(net).gt(line.net)) throw new AppError('VALIDATION_FAILED', 'Credit exceeds the original invoice line');
      const tax = Decimal.max(0, Decimal.min(new Decimal(line.tax).minus(priorTax),
        round(priorNet.plus(net).times(line.taxRate).div(100)).minus(priorTax)));
      const credit = { invoiceLineId: line.id, returnReceiptId: returnedId, qty, net: money(net), tax: money(tax) };
      allLines.push(credit);
      prior.push(credit);
    }
    const row = await repo.insertDocument(tx, {
      kind: 'CREDIT_NOTE', status: 'DRAFT', docNo: await nextDocNo(tx, 'CREDIT_NOTE', input.date),
      customerId: invoice.customerId, docDate: input.date, invoiceId: invoice.id, reason: input.reason,
      total: money(total(allLines.flatMap((line) => [line.net, line.tax]))),
    });
    await recordInitialStatus(tx, creditMoves, { entityId: row.id, actor: auth, to: 'DRAFT', reason: input.reason });
    await repo.insertCreditLines(tx, allLines.map((line) => ({ ...line, documentId: row.id })));
    return row.id;
  });
  return detail(auth, id, ['CREDIT_NOTE']);
}

export async function submitCredit(auth: AuthContext, id: string) {
  await withTransaction(txContext(auth), async (tx) => {
    const doc = await lockDoc(tx, auth, id, ['CREDIT_NOTE']);
    state(doc, 'DRAFT');
    state(await docOf(tx, auth, doc.invoiceId!, invoiceKinds, true), 'POSTED');
    const threshold = await getSetting<string>(tx, auth.companyId, CREDIT_THRESHOLD);
    const approval = await startApproval(tx, auth, { docType: 'CREDIT_NOTE', docTable: TABLE, docId: id, docNo: doc.docNo,
      value: { measure: 'NONE' }, addRulesOf: new Decimal(doc.total).gt(threshold) ? ['CREDIT_NOTE_HIGH'] : undefined });
    await transition(tx, creditMoves, { entityId: id, actor: auth, to: 'PENDING_APPROVAL', alsoSet: { approved_request_id: approval.id } });
  });
  return detail(auth, id, ['CREDIT_NOTE']);
}

registerApprovalHandler('CREDIT_NOTE', {
  async assertMayApprove(tx, approval, actor) {
    const doc = await lockDoc(tx, actor, approval.docId, ['CREDIT_NOTE']);
    state(doc, 'PENDING_APPROVAL');
    if (!actor.permissions.has(APPROVE)) throw new AppError('FORBIDDEN', 'Credit approval requires the credit note permission');
    if (doc.createdBy === actor.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'The credit note creator cannot approve it');
  },
  async onApproved(tx, approval, actor) {
    const doc = await lockDoc(tx, actor, approval.docId, ['CREDIT_NOTE']);
    const invoice = await docOf(tx, actor, doc.invoiceId!, invoiceKinds, true);
    state(invoice, 'POSTED');
    const original = new Map((await repo.invoiceLines(tx, invoice.id)).map((line) => [line.id, line]));
    const lines: JournalLineInput[] = [{ role: 'ACCOUNTS_RECEIVABLE', customerId: doc.customerId, credit: doc.total }];
    for (const credit of await repo.creditLines(tx, doc.id)) {
      lines.push({ role: kindAccount(invoice.kind), debit: credit.net });
      if (new Decimal(credit.tax).gt(0)) lines.push({ role: 'OUTPUT_TAX', debit: credit.tax, taxCodeId: original.get(credit.invoiceLineId)?.taxCodeId ?? undefined });
    }
    const journal = await postJournal(tx, actor, { event: doc.kind, sourceType: doc.kind, sourceId: doc.id,
      date: companyToday(), narration: doc.docNo, lines });
    await transition(tx, creditMoves, { entityId: doc.id, actor, to: 'POSTED', alsoSet: { journal_id: journal.id } });
    const bytes = await renderArDocument(tx, doc, null);
    const fileName = cleanFileName(`${doc.docNo}.pdf`);
    const attachment = await storeGeneratedFile(tx, { recordTable: TABLE, recordId: doc.id, fileName, bytes,
      contentType: 'application/pdf', description: doc.docNo });
    await recordInitialPdf(tx, actor, doc, { fileName, attachmentId: attachment.id, sha256: attachment.sha256 });
    await enqueueFbr(tx, actor, doc.id, true);
  },
  async onRejected(tx, approval, actor, reason) {
    const doc = await lockDoc(tx, actor, approval.docId, ['CREDIT_NOTE']);
    await transition(tx, creditMoves, { entityId: doc.id, actor, to: 'DRAFT', reason, alsoSet: { approved_request_id: null } });
  },
});

export const bankAccounts = (auth: AuthContext) => repo.bankAccounts(db, auth.companyId);

async function validateAllocations(tx: Tx, auth: AuthContext, customerId: string, date: string, gross: Decimal, allocations: CreateArReceipt['allocations']) {
  if (total(allocations.map((line) => line.amount)).gt(gross) || new Set(allocations.map((line) => line.invoiceId)).size !== allocations.length) {
    throw new AppError('AR_ALLOCATION_EXCEEDS_OPEN', 'Allocate at most the receipt total and select each invoice once');
  }
  for (const line of allocations) {
    const invoice = await docOf(tx, auth, line.invoiceId, invoiceKinds, true);
    state(invoice, 'POSTED');
    if (invoice.customerId !== customerId || invoice.docDate > date) throw new AppError('VALIDATION_FAILED', 'Allocate to a posted invoice of this customer dated on or before receipt');
    if (new Decimal(line.amount).gt(await repo.openAmount(tx, invoice.id, companyToday())) ||
        new Decimal(line.amount).gt(await repo.openAmount(tx, invoice.id, date))) {
      throw new AppError('AR_ALLOCATION_EXCEEDS_OPEN', 'Allocation exceeds the open invoice amount', { invoiceId: invoice.id });
    }
  }
}

export async function createReceipt(auth: AuthContext, input: CreateArReceipt) {
  documentDate(input.date);
  const id = await withTransaction(txContext(auth), async (tx) => {
    await lockCustomerCredit(tx, input.customerId);
    await customerOf(tx, auth, input.customerId);
    const banks = await repo.bankAccounts(tx, auth.companyId);
    if (!banks.some((bank) => bank.id === input.bankAccountId)) throw new AppError('VALIDATION_FAILED', 'Choose the active bank account mapped to customer receipts');
    const gross = new Decimal(input.amount).plus(input.whtAmount);
    await validateAllocations(tx, auth, input.customerId, input.date, gross, input.allocations);
    const doc = await repo.insertDocument(tx, {
      docNo: await nextDocNo(tx, 'CUSTOMER_RECEIPT', input.date), kind: 'CUSTOMER_RECEIPT', status: 'DRAFT',
      customerId: input.customerId, docDate: input.date, receivedAmount: input.amount, whtAmount: input.whtAmount,
      total: money(gross), bankAccountId: input.bankAccountId, bankReference: input.bankReference,
    });
    await recordInitialStatus(tx, receiptMoves, { entityId: doc.id, actor: auth, to: 'DRAFT' });
    if (input.allocations.length) await repo.insertAllocations(tx, input.allocations.map((a) => ({ ...a, receiptId: doc.id })));
    return doc.id;
  });
  return detail(auth, id, ['CUSTOMER_RECEIPT']);
}

export async function postReceipt(auth: AuthContext, id: string) {
  await withTransaction(txContext(auth), async (tx) => {
    const doc = await lockDoc(tx, auth, id, ['CUSTOMER_RECEIPT']);
    state(doc, 'DRAFT');
    const banks = await repo.bankAccounts(tx, auth.companyId);
    if (!banks.some((bank) => bank.id === doc.bankAccountId)) throw new AppError('VALIDATION_FAILED', 'The receipt bank mapping changed. Cancel and recreate the receipt');
    await validateAllocations(tx, auth, doc.customerId, doc.docDate, new Decimal(doc.total), await repo.allocations(tx, id));
    const lines: JournalLineInput[] = [
      { role: 'BANK', debit: doc.receivedAmount!, narration: doc.bankReference! },
      { role: 'ACCOUNTS_RECEIVABLE', customerId: doc.customerId, credit: doc.total },
    ];
    if (new Decimal(doc.whtAmount!).gt(0)) lines.push({ role: 'WHT_RECEIVABLE', debit: doc.whtAmount!, customerId: doc.customerId });
    const journal = await postJournal(tx, auth, { event: doc.kind, sourceType: doc.kind, sourceId: doc.id,
      date: doc.docDate, narration: doc.docNo, lines });
    await transition(tx, receiptMoves, { entityId: doc.id, actor: auth, to: 'POSTED', alsoSet: { journal_id: journal.id } });
  });
  return detail(auth, id, ['CUSTOMER_RECEIPT']);
}

export async function reverse(auth: AuthContext, id: string, kinds: readonly ArKind[], input: ESignRequest, meta: RequestMeta) {
  const existing = await docOf(db, auth, id, kinds);
  if (!auth.permissions.has(reverseKeys[existing.kind])) throw new AppError('FORBIDDEN', 'Only Finance can reverse this posted document');
  state(existing, 'POSTED');
  if (input.meaning !== 'REVERSED') throw new AppError('VALIDATION_FAILED', 'Sign this action as REVERSED');
  const proof = await verifySignature(auth, input, meta);
  await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const doc = await lockDoc(tx, auth, id, kinds);
    state(doc, 'POSTED');
    if (isInvoice(doc) && await repo.invoiceInUse(tx, id)) throw new AppError('IN_USE', 'Reverse or cancel the receipt and credit note first');
    const signature = await recordSignature(tx, proof, { table: TABLE, id }, ['REVERSED']);
    const reversed = await reverseJournal(tx, auth, { entryId: doc.journalId!, date: companyToday(), reason: proof.reason });
    await transition(tx, movesFor(doc.kind), { entityId: id, actor: auth, to: 'REVERSED', signature, alsoSet: { reverse_journal_id: reversed.id } });
  });
  return detail(auth, id, kinds);
}

export async function cancel(auth: AuthContext, id: string, kinds: readonly ArKind[], reason: string) {
  await withTransaction(txContext(auth, reason), async (tx) => {
    const doc = await lockDoc(tx, auth, id, kinds);
    state(doc, 'DRAFT');
    await transition(tx, movesFor(doc.kind), { entityId: id, actor: auth, to: 'CANCELLED', reason });
  });
  return detail(auth, id, kinds);
}
