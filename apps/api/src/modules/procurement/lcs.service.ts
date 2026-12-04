// Letters of credit (owner 2026-12-04, PRC-05; 0090).
//
// The Accountant (fin.lc.manage) records an LC for an import vendor (optionally one of its POs, same currency):
// DRAFT → OPEN (issued by the bank) → CLOSED, or DRAFT → CANCELLED. While OPEN, each bank advice is posted in PKR on
// its date (not in the future, not before the LC's issue date, an open period) with its journal, in one transaction:
//   MARGIN_DEPOSIT  Dr LC margin / Cr Bank        BANK_CHARGE  Dr LC bank charges / Cr Bank
//   RETIREMENT      Dr LC retirement clearing (amount) / Cr LC margin (margin applied) + Cr Bank (the rest)
//   MARGIN_REFUND   Dr Bank / Cr LC margin
// The margin never goes below zero; the bills retired never exceed the LC amount (LC_AMOUNT_EXCEEDED). The vendor
// payment that settles the vendor's invoices names the LC and credits LC retirement clearing instead of the bank
// (payments.service; never beyond what is retired and unsettled). A posting never changes: a Finance Manager
// (fin.lc.reverse) reverses it with an e-signature and a reason (journal mirrored on the reversal day). The LC closes
// once its margin is zero and its retirements are settled (LC_NOT_SETTLED). The DB re-checks all of this (0090).
import { Decimal } from 'decimal.js';
import { LcStatus, type LcDto, type LcListQuery, type LcPostingKind, type LcPostingRequest, type LcRequest, type Page, type ReverseLcPostingRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { journalsOfSource, postJournal, reverseJournal, type JournalLineInput } from '../../engines/posting';
import { assertPurchVendor, purchVendors } from '../masters/purch-refs.service';
import * as procurementRepo from './procurement.repo';
import * as repo from './lcs.repo';

export const LC_TABLE = 'purch.letters_of_credit';
export const LC_POSTING_TABLE = 'purch.lc_postings';
export const LC_DOC_TYPE = 'LETTER_OF_CREDIT';
/** Journal source type of every LC posting (source id = the LC). */
export const LC_SOURCE = 'LC';
export const LC_MANAGE = 'fin.lc.manage';
export const LC_REVERSE = 'fin.lc.reverse';

export const LcMoves = defineTransitions<LcStatus>({
  entityTable: LC_TABLE,
  statuses: LcStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: LC_MANAGE },
    { from: 'DRAFT', to: 'OPEN', permission: LC_MANAGE },
    { from: 'DRAFT', to: 'CANCELLED', permission: LC_MANAGE, reasonRequired: true },
    { from: 'OPEN', to: 'CLOSED', permission: LC_MANAGE },
  ],
});

export const LcPostingMoves = defineTransitions<'POSTED' | 'REVERSED'>({
  entityTable: LC_POSTING_TABLE,
  statuses: ['POSTED', 'REVERSED'],
  moves: [
    { from: null, to: 'POSTED', permission: LC_MANAGE },
    { from: 'POSTED', to: 'REVERSED', permission: LC_REVERSE, esign: ['REVERSED'], reasonRequired: true },
  ],
});

const EVENT: Record<LcPostingKind, 'LC_MARGIN_DEPOSIT' | 'LC_BANK_CHARGES' | 'LC_RETIREMENT' | 'LC_MARGIN_REFUND'> = {
  MARGIN_DEPOSIT: 'LC_MARGIN_DEPOSIT',
  BANK_CHARGE: 'LC_BANK_CHARGES',
  RETIREMENT: 'LC_RETIREMENT',
  MARGIN_REFUND: 'LC_MARGIN_REFUND',
};
const D = (v: Decimal.Value) => new Decimal(v);
const m2 = (v: Decimal) => v.toFixed(2);

/** Balances of an LC from its POSTED postings and the POSTED payments through it. */
export function lcBalances(postings: repo.LcPostingRow[], settled: string) {
  const live = postings.filter((p) => p.status === 'POSTED');
  const sum = (f: (p: repo.LcPostingRow) => Decimal.Value) => live.reduce((s, p) => s.plus(f(p)), D(0));
  const margin = sum((p) => (p.kind === 'MARGIN_DEPOSIT' ? p.amount : p.kind === 'MARGIN_REFUND' ? D(p.amount).neg() : p.kind === 'RETIREMENT' ? D(p.marginApplied).neg() : 0));
  const retired = sum((p) => (p.kind === 'RETIREMENT' ? p.amount : 0));
  const retiredForeign = sum((p) => (p.kind === 'RETIREMENT' ? (p.foreignAmount ?? 0) : 0));
  const charges = sum((p) => (p.kind === 'BANK_CHARGE' ? p.amount : 0));
  return { margin, retired, retiredForeign, charges, settled: D(settled), unsettled: retired.minus(settled) };
}

async function lockLc(tx: Tx, companyId: string, id: string): Promise<repo.LcRow> {
  const row = await repo.findLc(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Letter of credit not found');
  return row;
}

function assertStatus(row: repo.LcRow, ...allowed: LcStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(['CLOSED', 'CANCELLED'].includes(row.status) ? 'RECORD_LOCKED' : 'INVALID_TRANSITION', `LC ${row.docNo} is ${row.status}`, { status: row.status });
  }
}

// ---------------------------------------------------------------- reading

async function toDtos(q: Queryable, companyId: string, rows: repo.LcRow[]): Promise<LcDto[]> {
  const ids = rows.map((r) => r.id);
  const [postings, settled, vendors] = await Promise.all([
    repo.postingsOf(q, ids),
    repo.settledByLc(q, ids),
    purchVendors(q, companyId, rows.map((r) => r.vendorId)),
  ]);
  const names = await userNames(q, [...rows.map((r) => r.createdBy), ...postings.flatMap((p) => [p.createdBy, ...(p.reversedBy ? [p.reversedBy] : [])])]);
  const pos = new Map(
    await Promise.all(
      [...new Set(rows.flatMap((r) => (r.poId ? [r.poId] : [])))].map(async (poId) => [poId, (await procurementRepo.findPo(q, companyId, poId))?.docNo ?? ''] as const),
    ),
  );
  const journals = new Map(
    (await Promise.all(ids.map((lcId) => journalsOfSource(q, companyId, LC_SOURCE, lcId)))).flat().map((j) => [j.id, j.docNo]),
  );
  return rows.map((r) => {
    const mine = postings.filter((p) => p.lcId === r.id);
    const b = lcBalances(mine, settled.get(r.id) ?? '0');
    const vendor = vendors.get(r.vendorId);
    return {
      id: r.id,
      docNo: r.docNo,
      lcNo: r.lcNo,
      bankName: r.bankName,
      vendorId: r.vendorId,
      vendorCode: vendor?.code ?? '',
      vendorName: vendor?.name ?? '',
      poId: r.poId,
      poDocNo: r.poId ? (pos.get(r.poId) ?? null) : null,
      currency: r.currency,
      lcAmount: r.lcAmount,
      issueDate: r.issueDate,
      expiryDate: r.expiryDate,
      notes: r.notes,
      status: r.status,
      marginBalance: m2(b.margin),
      retired: m2(b.retired),
      retiredForeign: m2(b.retiredForeign),
      settled: m2(b.settled),
      unsettled: m2(b.unsettled),
      bankCharges: m2(b.charges),
      createdByName: names.get(r.createdBy) ?? '',
      createdAt: r.createdAt.toISOString(),
      postings: mine.map((p) => ({
        id: p.id,
        kind: p.kind,
        postingDate: p.postingDate,
        amount: p.amount,
        marginApplied: p.marginApplied,
        foreignAmount: p.foreignAmount,
        reference: p.reference,
        notes: p.notes,
        journalId: p.journalId,
        journalDocNo: journals.get(p.journalId) ?? '',
        status: p.status,
        createdByName: names.get(p.createdBy) ?? '',
        reversedByName: p.reversedBy ? (names.get(p.reversedBy) ?? '') : null,
        reversalDate: p.reversalDate,
        reversalReason: p.reversalReason,
      })),
    };
  });
}

export async function listLcs(auth: AuthContext, query: LcListQuery): Promise<Page<LcDto>> {
  const { rows, total } = await repo.listLcs(db, auth.companyId, query, query.pageSize, (query.page - 1) * query.pageSize);
  return { items: await toDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getLc(auth: AuthContext, id: string): Promise<LcDto> {
  const row = await repo.findLc(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Letter of credit not found');
  return (await toDtos(db, auth.companyId, [row]))[0]!;
}

/** For payments and landed costs (same module): the LC row and its balances. */
export async function lcForUse(q: Queryable, companyId: string, lcId: string) {
  const row = await repo.findLc(q, companyId, lcId);
  if (!row) throw new AppError('VALIDATION_FAILED', 'Letter of credit not found', { field: 'lcId' });
  const b = lcBalances(await repo.postingsOf(q, [lcId]), (await repo.settledByLc(q, [lcId])).get(lcId) ?? '0');
  return { row, ...b };
}

export async function lcDocNos(q: Queryable, companyId: string, ids: string[]): Promise<Map<string, string>> {
  return new Map((await repo.lcsByIds(q, companyId, ids)).map((r) => [r.id, r.docNo]));
}

// ---------------------------------------------------------------- writing

async function checkTerms(q: Queryable, auth: AuthContext, input: LcRequest): Promise<void> {
  await assertPurchVendor(q, auth.companyId, input.vendorId);
  if (input.expiryDate < input.issueDate) throw new AppError('VALIDATION_FAILED', 'The expiry date is before the issue date', { field: 'expiryDate' });
  if (input.currency === 'PKR') throw new AppError('VALIDATION_FAILED', 'An import LC is in the foreign currency of the bill', { field: 'currency' });
  if (input.poId) {
    const po = await procurementRepo.findPo(q, auth.companyId, input.poId);
    if (!po) throw new AppError('VALIDATION_FAILED', 'Purchase order not found', { field: 'poId' });
    if (po.vendorId !== input.vendorId || po.currency !== input.currency || po.poType !== 'IMPORT') {
      throw new AppError('LC_MISMATCH', `PO ${po.docNo} is not an import PO of this vendor in ${input.currency}`, { field: 'poId' });
    }
    if (['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(po.status)) {
      throw new AppError('LC_MISMATCH', `PO ${po.docNo} is ${po.status}; an LC is opened for an approved PO`, { field: 'poId' });
    }
  }
}

const termsOf = (input: LcRequest) => ({
  lcNo: input.lcNo.trim(),
  bankName: input.bankName.trim(),
  vendorId: input.vendorId,
  poId: input.poId ?? null,
  currency: input.currency,
  lcAmount: D(input.lcAmount).toFixed(2),
  issueDate: input.issueDate,
  expiryDate: input.expiryDate,
  notes: input.notes?.trim() || null,
});

export async function createLc(auth: AuthContext, input: LcRequest): Promise<LcDto> {
  const id = await withTransaction(txContext(auth, 'record letter of credit'), async (tx) => {
    await checkTerms(tx, auth, input);
    const row = await repo.insertLc(tx, { docNo: await nextDocNo(tx, LC_DOC_TYPE, input.issueDate), status: 'DRAFT', ...termsOf(input) });
    await recordInitialStatus(tx, LcMoves, { entityId: row.id, to: 'DRAFT', actor: auth });
    return row.id;
  });
  return getLc(auth, id);
}

export async function updateLc(auth: AuthContext, id: string, input: LcRequest): Promise<LcDto> {
  await withTransaction(txContext(auth, 'edit letter of credit'), async (tx) => {
    assertStatus(await lockLc(tx, auth.companyId, id), 'DRAFT');
    await checkTerms(tx, auth, input);
    await repo.updateLc(tx, id, termsOf(input));
  });
  return getLc(auth, id);
}

export async function openLc(auth: AuthContext, id: string): Promise<LcDto> {
  await withTransaction(txContext(auth, 'open letter of credit'), async (tx) => {
    const row = await lockLc(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT');
    await assertPurchVendor(tx, auth.companyId, row.vendorId);
    await transition(tx, LcMoves, { entityId: id, to: 'OPEN', actor: auth });
  });
  return getLc(auth, id);
}

export async function cancelLc(auth: AuthContext, id: string, reason: string): Promise<LcDto> {
  await withTransaction(txContext(auth, `cancel letter of credit: ${reason}`), async (tx) => {
    assertStatus(await lockLc(tx, auth.companyId, id), 'DRAFT');
    await transition(tx, LcMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
  });
  return getLc(auth, id);
}

export async function closeLc(auth: AuthContext, id: string): Promise<LcDto> {
  await withTransaction(txContext(auth, 'close letter of credit'), async (tx) => {
    const row = await lockLc(tx, auth.companyId, id);
    assertStatus(row, 'OPEN');
    const b = lcBalances(await repo.postingsOf(tx, [id]), (await repo.settledByLc(tx, [id])).get(id) ?? '0');
    if (!b.margin.isZero() || !b.unsettled.isZero()) {
      throw new AppError('LC_NOT_SETTLED', `LC ${row.docNo} holds margin ${m2(b.margin)} and ${m2(b.unsettled)} retired but not settled by a vendor payment`, {
        marginBalance: m2(b.margin),
        unsettled: m2(b.unsettled),
      });
    }
    await transition(tx, LcMoves, { entityId: id, to: 'CLOSED', actor: auth });
  });
  return getLc(auth, id);
}

/** Posts one bank advice on the LC with its journal (see the file header). */
export async function postLcAdvice(auth: AuthContext, id: string, input: LcPostingRequest): Promise<LcDto> {
  await withTransaction(txContext(auth, `LC posting ${input.kind}`), async (tx) => {
    const row = await lockLc(tx, auth.companyId, id);
    assertStatus(row, 'OPEN');
    if (input.postingDate > companyToday()) throw new AppError('VALIDATION_FAILED', 'The advice date cannot be in the future', { field: 'postingDate' });
    if (input.postingDate < row.issueDate) throw new AppError('VALIDATION_FAILED', `The advice date is before LC ${row.docNo} was issued`, { field: 'postingDate' });
    const amount = D(input.amount);
    const marginApplied = D(input.marginApplied ?? '0');
    const b = lcBalances(await repo.postingsOf(tx, [id]), (await repo.settledByLc(tx, [id])).get(id) ?? '0');
    if (input.kind !== 'RETIREMENT' && (!marginApplied.isZero() || input.foreignAmount)) {
      throw new AppError('VALIDATION_FAILED', 'Margin applied and the foreign amount belong to a retirement only', { field: 'marginApplied' });
    }
    if (input.kind === 'RETIREMENT') {
      if (!input.foreignAmount) throw new AppError('VALIDATION_FAILED', 'A retirement names the bill amount retired, in the LC currency', { field: 'foreignAmount' });
      if (marginApplied.gt(amount)) throw new AppError('VALIDATION_FAILED', 'The margin applied cannot exceed the amount retired', { field: 'marginApplied' });
      if (b.retiredForeign.plus(input.foreignAmount).gt(row.lcAmount)) {
        throw new AppError('LC_AMOUNT_EXCEEDED', `LC ${row.docNo} is for ${row.lcAmount} ${row.currency}; ${m2(b.retiredForeign)} is already retired`, {
          lcAmount: row.lcAmount,
          retired: m2(b.retiredForeign),
        });
      }
    }
    const fromMargin = input.kind === 'MARGIN_REFUND' ? amount : marginApplied;
    if (fromMargin.gt(b.margin)) {
      throw new AppError('LC_MARGIN_INSUFFICIENT', `LC ${row.docNo} holds a margin of ${m2(b.margin)}; ${m2(fromMargin)} cannot be taken from it`, { marginBalance: m2(b.margin) });
    }
    const a = m2(amount);
    const lines: JournalLineInput[] =
      input.kind === 'MARGIN_DEPOSIT' ? [{ role: 'LC_MARGIN', debit: a }, { role: 'BANK', credit: a }]
      : input.kind === 'BANK_CHARGE' ? [{ role: 'LC_BANK_CHARGES', debit: a }, { role: 'BANK', credit: a }]
      : input.kind === 'MARGIN_REFUND' ? [{ role: 'BANK', debit: a }, { role: 'LC_MARGIN', credit: a }]
      : [
          { role: 'LC_RETIREMENT_CLEARING', vendorId: row.vendorId, debit: a },
          ...(marginApplied.isZero() ? [] : [{ role: 'LC_MARGIN' as const, credit: m2(marginApplied) }]),
          ...(amount.minus(marginApplied).isZero() ? [] : [{ role: 'BANK' as const, credit: m2(amount.minus(marginApplied)) }]),
        ];
    const journal = await postJournal(tx, auth, {
      event: EVENT[input.kind],
      sourceType: LC_SOURCE,
      sourceId: id,
      date: input.postingDate,
      narration: `LC ${row.docNo} (${row.bankName} ${row.lcNo}) ${input.kind.replace('_', ' ').toLowerCase()} ref ${input.reference.trim()}`.slice(0, 500),
      lines,
    });
    const posting = await repo.insertPosting(tx, {
      lcId: id,
      kind: input.kind,
      postingDate: input.postingDate,
      amount: a,
      marginApplied: m2(marginApplied),
      foreignAmount: input.kind === 'RETIREMENT' ? D(input.foreignAmount!).toFixed(2) : null,
      reference: input.reference.trim(),
      notes: input.notes?.trim() || null,
      journalId: journal.id,
      status: 'POSTED',
    });
    await recordInitialStatus(tx, LcPostingMoves, { entityId: posting.id, to: 'POSTED', actor: auth });
  });
  return getLc(auth, id);
}

/** A Finance Manager reverses a posting (e-signature REVERSED + reason); the journal is mirrored today. */
export async function reverseLcPosting(auth: AuthContext, lcId: string, postingId: string, input: ReverseLcPostingRequest, meta: RequestMeta): Promise<LcDto> {
  if (input.signature.meaning !== 'REVERSED') throw new AppError('VALIDATION_FAILED', 'Reversing an LC posting needs the meaning REVERSED');
  const proof = await verifySignature(auth, input.signature, meta);
  const reason = input.signature.reason;
  await withTransaction(txContext(auth, `reverse LC posting: ${reason}`), async (tx) => {
    const lc = await lockLc(tx, auth.companyId, lcId);
    assertStatus(lc, 'OPEN');
    const p = await repo.findPosting(tx, auth.companyId, postingId, true);
    if (!p || p.lcId !== lcId) throw new AppError('NOT_FOUND', 'LC posting not found');
    if (p.status !== 'POSTED') throw new AppError('RECORD_LOCKED', 'This LC posting is already reversed');
    const b = lcBalances(await repo.postingsOf(tx, [lcId]), (await repo.settledByLc(tx, [lcId])).get(lcId) ?? '0');
    if (p.kind === 'MARGIN_DEPOSIT' && b.margin.lt(p.amount)) {
      throw new AppError('LC_MARGIN_INSUFFICIENT', `Only ${m2(b.margin)} of this deposit is still held; reverse the retirement or refund that used it first`);
    }
    if (p.kind === 'RETIREMENT' && b.unsettled.lt(p.amount)) {
      throw new AppError('LC_RETIREMENT_EXCEEDED', 'A vendor payment through the LC settles this retirement; reverse the payment first');
    }
    const date = companyToday();
    await reverseJournal(tx, auth, { entryId: p.journalId, date, reason: `LC ${lc.docNo} posting reversed: ${reason}` });
    const signature = await recordSignature(tx, proof, { table: LC_POSTING_TABLE, id: postingId }, ['REVERSED']);
    await transition(tx, LcPostingMoves, {
      entityId: postingId,
      to: 'REVERSED',
      actor: auth,
      signature,
      reason,
      alsoSet: { reversed_by: auth.userId, reversed_at: new Date().toISOString(), reversal_date: date, reversal_reason: reason },
    });
  });
  return getLc(auth, lcId);
}
