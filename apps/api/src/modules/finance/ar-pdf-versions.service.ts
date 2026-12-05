import { createHash } from 'node:crypto';
import { ArPdfStatus, type ArPdfVersionDto, type ArKind } from '@albert/shared';
import { db, withTransaction, type Tx } from '../../db/client';
import { attachmentIdsOf, cleanFileName, download, storeGeneratedFile } from '../../core/attachments/attachments.service';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { defineTransitions, recordInitialStatus, systemActor, transition, type Actor } from '../../core/transition/transition';
import { salesCustomers } from '../masters/sales-refs.service';
import { renderInvoice } from './ar.pdf';
import * as ar from './ar.repo';
import * as repo from './fbr.repo';

const TABLE = 'fin.ar_documents';
const moves = defineTransitions<ArPdfStatus>({ entityTable: 'fin.ar_pdf_versions', statuses: ArPdfStatus, moves: [
  { from: null, to: 'CURRENT', permission: 'SYSTEM' },
  { from: 'CURRENT', to: 'SUPERSEDED', permission: 'SYSTEM', reasonRequired: true },
] });
const onInvoicePost = defineTransitions<ArPdfStatus>({ ...moves, moves: [{ from: null, to: 'CURRENT', permission: 'fin.invoice.manage' }] });
const onCreditPost = defineTransitions<ArPdfStatus>({ ...moves, moves: [{ from: null, to: 'CURRENT', permission: 'fin.credit_note.approve' }] });
const onFinanceRequest = defineTransitions<ArPdfStatus>({ ...moves, moves: [{ from: null, to: 'CURRENT', permission: 'fin.fbr.retry' }] });

export async function recordInitialPdf(tx: Tx, actor: Actor, doc: ar.ArRow, file: {
  fileName: string; attachmentId: string; sha256: string;
}) {
  const row = await repo.insertPdf(tx, { documentId: doc.id, version: 1, status: 'CURRENT', ...file });
  await recordInitialStatus(tx, doc.kind === 'CREDIT_NOTE' ? onCreditPost : onInvoicePost, {
    entityId: row.id, actor, to: 'CURRENT',
  });
}

export async function renderArDocument(tx: Tx, doc: ar.ArRow, number: string | null) {
  const customer = (await salesCustomers(tx, doc.companyId, [doc.customerId])).get(doc.customerId);
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found');
  const invoices = await ar.invoiceLines(tx, doc.invoiceId ?? doc.id);
  if (doc.kind !== 'CREDIT_NOTE') return renderInvoice(tx, doc, customer, invoices, number);
  const original = await ar.document(tx, doc.companyId, doc.invoiceId!);
  const byLine = new Map(invoices.map((line) => [line.id, line]));
  const credits = await ar.creditLines(tx, doc.id);
  const lines = credits.map((credit) => {
    const line = byLine.get(credit.invoiceLineId);
    if (!line) throw new AppError('NOT_FOUND', 'Original invoice line not found');
    return { ...line, qty: credit.qty, net: credit.net, tax: credit.tax, batches: [], tollMaterials: [] };
  });
  return renderInvoice(tx, doc, customer, lines, number, original?.docNo);
}

export async function ensureCurrentPdf(companyId: string, documentId: string, requestedBy?: AuthContext) {
  const actor = requestedBy ?? systemActor(companyId);
  return withTransaction(txContext(actor), async (tx) => {
    const doc = await ar.document(tx, companyId, documentId, true);
    if (!doc || doc.origin === 'OPENING' || !['POSTED', 'REVERSED'].includes(doc.status) || doc.kind === 'CUSTOMER_RECEIPT') return;
    const [previous] = await repo.pdfVersions(tx, companyId, documentId);
    const submitted = await repo.forDocument(tx, companyId, documentId);
    const number = submitted?.fbrInvoiceNo ?? null;
    if (previous && (requestedBy || previous.fbrInvoiceNo === number)) return previous;
    // Invoices created before FBR already have the original checksum and attachment in the posted record.
    if (!previous && doc.fileName && !number) return;
    const version = (previous?.version ?? 0) + 1;
    const fileName = cleanFileName(`${doc.docNo}-v${version}.pdf`);
    const bytes = await renderArDocument(tx, doc, number);
    const file = await storeGeneratedFile(tx, { recordTable: TABLE, recordId: doc.id, fileName, bytes,
      contentType: 'application/pdf', description: `${doc.docNo} PDF version ${version}` });
    if (previous) await transition(tx, moves, { entityId: previous.id, actor, to: 'SUPERSEDED', reason: 'Recorded FBR number' });
    const row = await repo.insertPdf(tx, { documentId, version, status: 'CURRENT', attachmentId: file.id,
      fileName, sha256: file.sha256, fbrInvoiceNo: number });
    const creation = requestedBy ? (requestedBy.permissions.has('fin.fbr.retry') ? onFinanceRequest : onInvoicePost) : moves;
    await recordInitialStatus(tx, creation, { entityId: row.id, actor, to: 'CURRENT' });
    return row;
  });
}

export async function pdfManifest(auth: AuthContext, id: string): Promise<ArPdfVersionDto[]> {
  return (await repo.pdfVersions(db, auth.companyId, id)).map(({ id: versionId, version, status, fileName, fbrInvoiceNo }) => ({
    id: versionId, version, status, fileName, fbrInvoiceNo,
  }));
}

export async function downloadArPdf(auth: AuthContext, id: string, kinds: readonly ArKind[], versionId?: string) {
  const doc = await ar.document(db, auth.companyId, id);
  if (!doc || doc.origin === 'OPENING' || !kinds.includes(doc.kind) || !['POSTED', 'REVERSED'].includes(doc.status)) {
    throw new AppError('NOT_FOUND', 'Post the document to issue its PDF');
  }
  const versions = await repo.pdfVersions(db, auth.companyId, id);
  const version = versionId ? versions.find((row) => row.id === versionId) : versions.find((row) => row.status === 'CURRENT');
  if (versionId && !version) throw new AppError('NOT_FOUND', 'PDF version not found');
  if (!version && !doc.fileName) throw new AppError('NOT_FOUND', 'This document has no issued PDF');
  const attachmentId = version?.attachmentId ?? (await attachmentIdsOf(db, auth.companyId, TABLE, [id])).get(id);
  const checksum = version?.sha256 ?? doc.checksum;
  const fileName = version?.fileName ?? doc.fileName;
  if (!attachmentId || !checksum || !fileName) throw new AppError('FILE_INTEGRITY_FAILED', 'The stored document PDF is missing');
  const { meta, bytes } = await download(auth, attachmentId);
  if (meta.sha256 !== checksum || createHash('sha256').update(bytes).digest('hex') !== checksum) {
    throw new AppError('FILE_INTEGRITY_FAILED', 'The document PDF does not match its checksum');
  }
  return { bytes, fileName };
}
