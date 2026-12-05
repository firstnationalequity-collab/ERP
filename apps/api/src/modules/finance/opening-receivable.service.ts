import { ArStatus, type OpeningInvoiceRow } from '@albert/shared';
import type { AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import type { Tx } from '../../db/client';
import { postJournal } from '../../engines/posting';
import { assertSalesCustomer } from '../masters/sales-refs.service';
import { lockCustomerCredit } from '../sales/ar-refs.service';
import * as repo from './ar.repo';

const moves = defineTransitions<ArStatus>({
  entityTable: 'fin.ar_documents', statuses: ArStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'fin.opening.import' },
    { from: 'DRAFT', to: 'POSTED', permission: 'fin.opening.import' },
  ],
});

export async function importOpeningReceivable(tx: Tx, auth: AuthContext, row: OpeningInvoiceRow, postingDate: string, runId?: string) {
  if (!auth.permissions.has('fin.opening.import')) throw new AppError('FORBIDDEN', 'Finance Manager opening import permission is required');
  await assertSalesCustomer(tx, auth.companyId, row.partyId);
  if (runId) await lockCustomerCredit(tx, row.partyId);
  if (await repo.openingReferenceTaken(tx, auth.companyId, row.partyId, row.legacyInvoiceNo)) {
    throw new AppError('ALREADY_EXISTS', 'This customer opening invoice already exists');
  }
  if (!runId) return;
  const docNo = await nextDocNo(tx, 'OPENING_AR', postingDate);
  const doc = await repo.insertDocument(tx, {
    docNo, origin: 'OPENING', openingImportId: runId, legacyInvoiceNo: row.legacyInvoiceNo, legacyOriginalPkr: row.originalPkr,
    kind: 'SALES_INVOICE', status: 'DRAFT', customerId: row.partyId, docDate: row.invoiceDate, dueDate: row.dueDate, total: row.outstandingPkr,
  });
  await recordInitialStatus(tx, moves, { entityId: doc.id, actor: auth, to: 'DRAFT' });
  const journal = await postJournal(tx, auth, {
    event: 'OPENING_AR', sourceType: 'OPENING_AR', sourceId: doc.id, date: postingDate, narration: docNo,
    lines: [
      { role: 'ACCOUNTS_RECEIVABLE', debit: row.outstandingPkr, customerId: row.partyId },
      { role: 'OPENING_BALANCE_EQUITY', credit: row.outstandingPkr },
    ],
  });
  await transition(tx, moves, { entityId: doc.id, actor: auth, to: 'POSTED', alsoSet: { journal_id: journal.id } });
}
