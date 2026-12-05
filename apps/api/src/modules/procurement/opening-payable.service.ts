import { VendorInvoiceStatus, type OpeningInvoiceRow } from '@albert/shared';
import type { AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import type { Tx } from '../../db/client';
import { postJournal } from '../../engines/posting';
import { assertPurchVendor } from '../masters/purch-refs.service';
import * as repo from './invoices.repo';

const moves = defineTransitions<VendorInvoiceStatus>({
  entityTable: 'purch.vendor_invoices', statuses: VendorInvoiceStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'fin.opening.import' },
    { from: 'DRAFT', to: 'POSTED', permission: 'fin.opening.import' },
  ],
});

export async function importOpeningPayable(tx: Tx, auth: AuthContext, row: OpeningInvoiceRow, postingDate: string, runId?: string) {
  if (!auth.permissions.has('fin.opening.import')) throw new AppError('FORBIDDEN', 'Finance Manager opening import permission is required');
  await assertPurchVendor(tx, auth.companyId, row.partyId);
  if (await repo.invoiceNoTaken(tx, auth.companyId, row.partyId, row.legacyInvoiceNo)) {
    throw new AppError('ALREADY_EXISTS', 'This vendor invoice already exists');
  }
  if (!runId) return;
  const docNo = await nextDocNo(tx, 'OPENING_AP', postingDate);
  const id = await repo.insertOpeningInvoice(tx, {
    docNo, origin: 'OPENING', openingImportId: runId, legacyOriginalPkr: row.originalPkr,
    invoiceType: 'CHARGES', status: 'DRAFT', vendorId: row.partyId, vendorInvoiceNo: row.legacyInvoiceNo,
    invoiceDate: row.invoiceDate, dueDate: row.dueDate, exchangeRateDate: row.invoiceDate, exchangeRate: '1', currency: 'PKR',
    goodsAmount: row.outstandingPkr, taxAmount: '0', totalAmount: row.outstandingPkr, totalPkr: row.outstandingPkr,
  });
  await recordInitialStatus(tx, moves, { entityId: id, actor: auth, to: 'DRAFT' });
  await postJournal(tx, auth, {
    event: 'OPENING_AP', sourceType: 'OPENING_AP', sourceId: id, date: postingDate, narration: docNo,
    lines: [
      { role: 'OPENING_BALANCE_EQUITY', debit: row.outstandingPkr },
      { role: 'ACCOUNTS_PAYABLE', credit: row.outstandingPkr, vendorId: row.partyId },
    ],
  });
  await transition(tx, moves, { entityId: id, actor: auth, to: 'POSTED', alsoSet: {
    posting_date: postingDate, posted_by: auth.userId, posted_at: new Date().toISOString(),
  } });
}
