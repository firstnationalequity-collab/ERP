// Journals, read only (M2 task 7): list and detail behind fin.view (checked in the routes). Journals are written
// only by engines/posting inside the business transaction that causes them; manual vouchers come with M8.
import { and, gte, ilike, inArray, isNull, isNotNull, lte, or, eq, sql } from 'drizzle-orm';
import type { JournalEntryDetailDto, JournalEntryDto, JournalImpactQuery, JournalLineDto, JournalListQuery, Page } from '@albert/shared';
import { txContext, type RequestMeta } from '../../core/auth/auth.service';
import { withTransaction, type Tx } from '../../db/client';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { cancelManualJournal, createManualJournal, JOURNAL_TABLE, postManualJournal, reverseManualJournal } from '../../engines/posting/posting.engine';
import * as approvalRepo from '../../core/approvals/approvals.repo';
import { cancelApproval, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { getCustomer, getVendor } from '../masters/parties.service';
import type { CancelManualJournal, CreateManualJournal, ReverseManualJournal } from '@albert/shared';
import { db } from '../../db/client';
import { likePattern, listWhere } from '../../db/list';
import { journalEntries } from '../../db/schema/fin';
import { AppError } from '../../core/errors';
import type { AuthContext } from '../../core/auth/auth.service';
import * as repo from './finance.repo';
import { stockPostingTime } from '../../engines/inventory';

function toDto(e: repo.JournalEntryRow): JournalEntryDto {
  return {
    id: e.id,
    docNo: e.docNo,
    entryDate: e.entryDate,
    periodId: e.periodId,
    sourceType: e.sourceType,
    sourceId: e.sourceId,
    event: e.event,
    narration: e.narration,
    status: e.status,
    total: e.total,
    postedAt: e.postedAt?.toISOString() ?? null,
    postedBy: e.postedBy,
    reversalOf: e.reversalOf,
    reversalId: e.reversalId,
    reversedAt: e.reversedAt?.toISOString() ?? null,
    reversedBy: e.reversedBy,
    createdAt: e.createdAt.toISOString(),
    createdBy: e.createdBy,
  };
}

export async function listJournals(auth: AuthContext, q: JournalListQuery): Promise<Page<JournalEntryDto>> {
  if (q.dateFrom && q.dateTo && q.dateFrom > q.dateTo) throw new AppError('VALIDATION_FAILED', 'The start date is after the end date');
  const where = listWhere(
    journalEntries.companyId,
    {
      searchCols: [],
      extra: [
        q.search ? or(ilike(journalEntries.docNo, likePattern(q.search)), ilike(journalEntries.narration, likePattern(q.search))) : undefined,
        q.status ? eq(journalEntries.status, q.status) : undefined,
        q.event ? eq(journalEntries.event, q.event) : undefined,
        q.kind === 'MANUAL' ? isNull(journalEntries.event) : q.kind === 'SYSTEM' ? isNotNull(journalEntries.event) : undefined,
        q.sourceType ? eq(journalEntries.sourceType, q.sourceType) : undefined,
        q.sourceId ? eq(journalEntries.sourceId, q.sourceId) : undefined,
        q.dateFrom ? gte(journalEntries.entryDate, q.dateFrom) : undefined,
        q.dateTo ? lte(journalEntries.entryDate, q.dateTo) : undefined,
      ],
    },
    auth.companyId,
  );
  const paging = { limit: q.pageSize, offset: (q.page - 1) * q.pageSize };
  const [rows, total] = await Promise.all([repo.listJournalEntries(db, where, paging), repo.countJournalEntries(db, where)]);
  return { items: rows.map(toDto), total, page: q.page, pageSize: q.pageSize };
}

export async function getJournal(auth: AuthContext, id: string): Promise<JournalEntryDetailDto> {
  const entry = await repo.findJournalEntry(db, auth.companyId, id);
  if (!entry) throw new AppError('NOT_FOUND', 'Journal entry not found');
  const lines = await repo.journalLinesOf(db, id);
  const approval = entry.sourceType === 'MANUAL'
    ? (await approvalRepo.recentApprovalsOf(db, auth.companyId, JOURNAL_TABLE, id))[0]
    : undefined;
  return {
    ...toDto(entry),
    approvalId: approval?.id,
    approvalStatus: approval?.status,
    lines: lines.map(journalLineDto),
  };
}

function journalLineDto(line: repo.JournalLineRow): JournalLineDto {
  return {
    id: line.id, lineNo: line.lineNo, accountId: line.accountId, accountCode: line.accountCode,
    accountName: line.accountName, debit: line.debit, credit: line.credit, costCenterId: line.costCenterId,
    customerId: line.customerId, vendorId: line.vendorId, productionOrderId: line.productionOrderId,
    taxCodeId: line.taxCodeId, narration: line.narration,
  };
}

export async function documentImpact(auth: AuthContext, query: JournalImpactQuery): Promise<Page<JournalEntryDetailDto>> {
  const pageSize = 10;
  return db.transaction(async (tx) => {
    const movementTime = query.movementId
      ? await stockPostingTime(tx, auth.companyId, query.movementId, query.sourceType, query.sourceId) : undefined;
    if (query.movementId && !movementTime) throw new AppError('NOT_FOUND', 'Posting movement not found');
    const where = and(eq(journalEntries.companyId, auth.companyId), eq(journalEntries.sourceType, query.sourceType),
      eq(journalEntries.sourceId, query.sourceId), inArray(journalEntries.status, ['POSTED', 'REVERSED']),
      movementTime ? sql`${journalEntries.createdAt} = ${movementTime}::timestamptz` : undefined,
      query.events ? inArray(journalEntries.event, query.events) : undefined);
    const rows = await repo.listJournalEntries(tx, where, { limit: pageSize, offset: (query.page - 1) * pageSize });
    const lines = await repo.journalLinesOfEntries(tx, rows.map((row) => row.id));
    const total = await repo.countJournalEntries(tx, where);
    return { page: query.page, pageSize, total,
      items: rows.map((row) => ({ ...toDto(row), lines: lines.filter((line) => line.entryId === row.id).map(journalLineDto) })) };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

async function manualDraft(tx: Tx, auth: AuthContext, id: string) {
  const entry = await repo.findJournalEntry(tx, auth.companyId, id, true);
  if (!entry || entry.sourceType !== 'MANUAL' || entry.reversalOf) throw new AppError('NOT_FOUND', 'Manual journal voucher not found');
  if (entry.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', 'Only draft vouchers can enter approval');
  return entry;
}

export async function create(auth: AuthContext, input: CreateManualJournal) {
  if (!auth.permissions.has('fin.journal.manage')) throw new AppError('FORBIDDEN', 'Manual journal permission required');
  for (const customerId of new Set(input.lines.flatMap((line) => line.customerId ? [line.customerId] : []))) {
    await getCustomer(auth, customerId);
  }
  for (const vendorId of new Set(input.lines.flatMap((line) => line.vendorId ? [line.vendorId] : []))) {
    await getVendor(auth, vendorId);
  }
  const id = await withTransaction(txContext(auth), (tx) => createManualJournal(tx, auth, input));
  return getJournal(auth, id);
}

export async function submit(auth: AuthContext, id: string) {
  if (!auth.permissions.has('fin.journal.manage')) throw new AppError('FORBIDDEN', 'Manual journal permission required');
  await withTransaction(txContext(auth), async (tx) => {
    const entry = await manualDraft(tx, auth, id);
    const [latest] = await approvalRepo.recentApprovalsOf(tx, auth.companyId, JOURNAL_TABLE, id);
    if (latest?.status === 'PENDING' || latest?.status === 'APPROVED') {
      throw new AppError('INVALID_TRANSITION', 'The journal is already submitted or approved');
    }
    await startApproval(tx, auth, {
      docType: 'JOURNAL', docTable: JOURNAL_TABLE, docId: id, docNo: entry.docNo, value: { measure: 'NONE' },
    });
  });
  return getJournal(auth, id);
}

registerApprovalHandler('JOURNAL', {
  async assertMayApprove(tx, approval, actor) {
    const journal = await manualDraft(tx, actor, approval.docId);
    if (!actor.permissions.has('fin.journal.approve')) throw new AppError('FORBIDDEN', 'Manual journal approval requires Finance Manager permission');
    if (journal.createdBy === actor.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'The journal creator cannot approve it');
  },
  async onApproved() {
    // The approved request is kept on the voucher; posting is a separate action.
  },
  async onRejected() {
    // The voucher remains a draft and the decision remains in the approval history.
  },
});

export async function post(auth: AuthContext, id: string) {
  await withTransaction(txContext(auth), async (tx) => {
    await manualDraft(tx, auth, id);
    const [approval] = await approvalRepo.recentApprovalsOf(tx, auth.companyId, JOURNAL_TABLE, id);
    if (approval?.status !== 'APPROVED') throw new AppError('INVALID_TRANSITION', 'Approve the voucher before posting it');
    await postManualJournal(tx, auth, id);
  });
  return getJournal(auth, id);
}

/** Owner 03-12-2026 (0071): DRAFT → CANCELLED by the creator or the Finance Manager; a waiting approval is withdrawn. */
export async function cancel(auth: AuthContext, id: string, input: CancelManualJournal) {
  await withTransaction(txContext(auth, input.reason), async (tx) => {
    const entry = await repo.findJournalEntry(tx, auth.companyId, id, true);
    if (!entry || entry.sourceType !== 'MANUAL' || entry.reversalOf) throw new AppError('NOT_FOUND', 'Manual journal voucher not found');
    if (entry.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', `Journal ${entry.docNo} is ${entry.status}; only a DRAFT voucher is cancelled`);
    await cancelApproval(tx, auth, JOURNAL_TABLE, id, input.reason);
    await cancelManualJournal(tx, auth, id, input.reason);
  });
  return getJournal(auth, id);
}

export async function reverse(auth: AuthContext, id: string, input: ReverseManualJournal, meta: RequestMeta) {
  if (!auth.permissions.has('fin.journal.reverse')) throw new AppError('FORBIDDEN', 'Manual journal reversal requires Finance Manager permission');
  if (input.signature.meaning !== 'REVERSED') throw new AppError('VALIDATION_FAILED', 'Sign this action as REVERSED');
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const entry = await repo.findJournalEntry(tx, auth.companyId, id, true);
    if (!entry || entry.sourceType !== 'MANUAL') throw new AppError('NOT_FOUND', 'Manual journal voucher not found');
    const signature = await recordSignature(tx, proof, { table: JOURNAL_TABLE, id }, ['REVERSED']);
    await reverseManualJournal(tx, auth, { entryId: id, date: input.date, reason: proof.reason }, signature);
  });
  return getJournal(auth, id);
}
