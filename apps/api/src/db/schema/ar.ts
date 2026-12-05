import { boolean, date, integer, jsonb, numeric, text } from 'drizzle-orm/pg-core';
import type { ArKind, ArStatus, ArPdfStatus, FbrStatus, FbrMode, FbrConnector } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';
import { fin } from './fin';

export type InvoiceBatch = { batchNo: string; lotNo: string; qty: string };
export type TollMaterial = { batchNo: string; itemId: string; name: string; cost: string; charge: string };

export const arDocuments = fin.table('ar_documents', {
  id: identityId(), companyId: companyId(), docNo: text('doc_no').notNull(),
  kind: text('kind').$type<ArKind>().notNull(), status: text('status').$type<ArStatus>().notNull(),
  customerId: bigintString('customer_id').notNull(), docDate: date('doc_date', { mode: 'string' }).notNull(),
  dueDate: date('due_date', { mode: 'string' }), invoiceId: bigintString('invoice_id'), reason: text('reason'),
  bankAccountId: bigintString('bank_account_id'), bankReference: text('bank_reference'),
  receivedAmount: numeric('received_amount', { precision: 18, scale: 2 }), whtAmount: numeric('wht_amount', { precision: 18, scale: 2 }),
  total: numeric('total', { precision: 18, scale: 2 }).notNull(), journalId: bigintString('journal_id'),
  reverseJournalId: bigintString('reverse_journal_id'), approvedRequestId: bigintString('approved_request_id'),
  origin: text('origin').$type<'NATIVE' | 'OPENING'>().notNull().default('NATIVE'),
  openingImportId: bigintString('opening_import_id'), legacyInvoiceNo: text('legacy_invoice_no'),
  legacyOriginalPkr: numeric('legacy_original_pkr', { precision: 18, scale: 2 }),
  fileName: text('file_name'), checksum: text('checksum'), ...auditColumns(),
});

export const arInvoiceLines = fin.table('ar_invoice_lines', {
  id: identityId(), companyId: companyId(), documentId: bigintString('document_id').notNull(),
  deliveryLineId: bigintString('delivery_line_id').notNull(), itemId: bigintString('item_id').notNull(), taxCodeId: bigintString('tax_code_id'),
  taxRate: numeric('tax_rate', { precision: 9, scale: 4 }).notNull(), qty: numeric('qty', { precision: 18, scale: 4 }).notNull(),
  baseQty: numeric('base_qty', { precision: 18, scale: 4 }).notNull(), sourcePrice: numeric('source_price', { precision: 18, scale: 6 }).notNull(),
  exchangeRate: numeric('exchange_rate', { precision: 18, scale: 6 }).notNull(), sourceCurrency: text('source_currency').notNull(),
  net: numeric('net', { precision: 18, scale: 2 }).notNull(), tax: numeric('tax', { precision: 18, scale: 2 }).notNull(),
  batches: jsonb('batches').$type<InvoiceBatch[]>().notNull(), tollMaterials: jsonb('toll_materials').$type<TollMaterial[]>().notNull(),
  ...auditColumns(),
});

export const arCreditLines = fin.table('ar_credit_lines', {
  id: identityId(), companyId: companyId(), documentId: bigintString('document_id').notNull(),
  invoiceLineId: bigintString('invoice_line_id').notNull(), returnReceiptId: bigintString('return_receipt_id'),
  qty: numeric('qty', { precision: 18, scale: 4 }), net: numeric('net', { precision: 18, scale: 2 }).notNull(),
  tax: numeric('tax', { precision: 18, scale: 2 }).notNull(), ...auditColumns(),
});

export const fbrSubmissions = fin.table('fbr_submissions', {
  id: identityId(), companyId: companyId(), documentId: bigintString('document_id').notNull(),
  mode: text('mode').$type<Exclude<FbrMode, 'off'>>().notNull(),
  connector: text('connector').$type<FbrConnector>().notNull(),
  status: text('status').$type<FbrStatus>().notNull(),
  attempts: integer('attempts').notNull().default(0),
  dispatchedAt: tstz('dispatched_at'), nextAttemptAt: tstz('next_attempt_at').defaultNow(),
  request: jsonb('request'), response: jsonb('response'),
  fbrInvoiceNo: text('fbr_invoice_no'), error: text('error'),
  needsReconciliation: boolean('needs_reconciliation').notNull().default(false),
  ...auditColumns(),
});

export const arPdfVersions = fin.table('ar_pdf_versions', {
  id: identityId(), companyId: companyId(), documentId: bigintString('document_id').notNull(),
  attachmentId: bigintString('attachment_id').notNull(), version: integer('version').notNull(),
  status: text('status').$type<ArPdfStatus>().notNull(), fileName: text('file_name').notNull(),
  sha256: text('sha256').notNull(), fbrInvoiceNo: text('fbr_invoice_no'),
  ...auditColumns(),
});

export const arAllocations = fin.table('ar_allocations', {
  id: identityId(), companyId: companyId(), receiptId: bigintString('receipt_id').notNull(), invoiceId: bigintString('invoice_id').notNull(),
  amount: numeric('amount', { precision: 18, scale: 2 }).notNull(), ...auditColumns(),
});
