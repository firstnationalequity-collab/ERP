// Bank reconciliation (FIN-02, owner 2026-12-05; 0108). The Accountant (fin.bank.reconcile) imports or enters
// statement lines per bank account, matches them to posted book lines (auto by amount + reference, or by hand) and
// records the statement balances of a month; the Finance Manager (fin.bank.lock) locks a reconciled month with an
// e-signature. Nothing here posts: a bank charge on the statement is booked by a journal voucher, then matched.
// The database re-checks every rule (0108 guards) and computes the lock figures itself (fin.bank_rec_figures).
import { Decimal } from 'decimal.js';
import {
  type PermissionKey,
  BankMatchStatus,
  BankReconciliationStatus,
  BankStatementLineStatus,
  type AddStatementLinesRequest,
  type BankAccountDto,
  type BankLinesQuery,
  type BookLineDto,
  type CreateReconciliationRequest,
  type LockReconciliationRequest,
  type ManualMatchRequest,
  type ReconciliationDto,
  type ReconciliationQuery,
  type ReconciliationStatementDto,
  type StatementLineDto,
  type UpdateReconciliationRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { addDays, companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import * as repo from './bank.repo';

export const RECONCILE: PermissionKey = 'fin.bank.reconcile';
export const LOCK: PermissionKey = 'fin.bank.lock';
const LINE_TABLE = 'fin.bank_statement_lines';
const MATCH_TABLE = 'fin.bank_matches';
const REC_TABLE = 'fin.bank_reconciliations';

export const StatementLineMoves = defineTransitions<BankStatementLineStatus>({
  entityTable: LINE_TABLE,
  statuses: BankStatementLineStatus,
  moves: [
    { from: null, to: 'ACTIVE', permission: RECONCILE },
    { from: 'ACTIVE', to: 'VOIDED', permission: RECONCILE, reasonRequired: true },
  ],
});
export const MatchMoves = defineTransitions<BankMatchStatus>({
  entityTable: MATCH_TABLE,
  statuses: BankMatchStatus,
  moves: [
    { from: null, to: 'ACTIVE', permission: RECONCILE },
    { from: 'ACTIVE', to: 'UNDONE', permission: RECONCILE, reasonRequired: true },
  ],
});
export const ReconciliationMoves = defineTransitions<BankReconciliationStatus>({
  entityTable: REC_TABLE,
  statuses: BankReconciliationStatus,
  moves: [
    { from: null, to: 'OPEN', permission: RECONCILE },
    { from: 'OPEN', to: 'LOCKED', permission: LOCK, esign: ['APPROVED'] },
  ],
});

const D = (v: Decimal.Value) => new Decimal(v);
const m2 = (v: Decimal.Value) => D(v).toFixed(2);
/** The month end of YYYY-MM-01. */
export function monthEnd(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return addDays(next, -1);
}

function need(auth: AuthContext, key: PermissionKey, what: string): void {
  if (!auth.permissions.has(key)) throw new AppError('FORBIDDEN', `${what} (${key})`);
}

async function bankAccount(q: Queryable, companyId: string, accountId: string): Promise<BankAccountDto> {
  const account = (await repo.bankAccounts(q, companyId)).find((a) => a.id === accountId);
  if (!account) throw new AppError('VALIDATION_FAILED', 'Choose a bank account (an account with posting role BANK)', { field: 'accountId' });
  return account;
}

function assertAfterLock(date: string, lockedThrough: string | null, what: string): void {
  if (lockedThrough && date <= lockedThrough) {
    throw new AppError('RECONCILIATION_LOCKED', `${what} is dated ${date.split('-').reverse().join('-')}, in a locked month (locked through ${lockedThrough.split('-').reverse().join('-')})`);
  }
}

const statementDto = (r: Awaited<ReturnType<typeof repo.statementLines>>[number]): StatementLineDto => ({
  id: r.id, accountId: r.accountId, txnDate: r.txnDate, description: r.description, reference: r.reference, amount: m2(r.amount),
  source: r.source, importRef: r.importRef, status: r.status, voidReason: r.voidReason, matchId: r.matchId,
});
const bookDto = (r: repo.BookLineRow): BookLineDto => ({
  journalLineId: r.journalLineId, entryId: r.entryId, docNo: r.docNo, entryDate: r.entryDate, sourceType: r.sourceType,
  narration: r.narration, amount: m2(r.amount), references: r.references, matchId: r.matchId,
});

// ---------------------------------------------------------------- accounts and lines

export const listBankAccounts = (auth: AuthContext): Promise<BankAccountDto[]> => repo.bankAccounts(db, auth.companyId);

export async function listStatementLines(auth: AuthContext, query: BankLinesQuery): Promise<StatementLineDto[]> {
  await bankAccount(db, auth.companyId, query.accountId);
  const rows = await repo.statementLines(db, auth.companyId, query);
  return rows.filter((r) => query.unmatched !== 'true' || (r.status === 'ACTIVE' && !r.matchId)).map(statementDto);
}

export async function listBookLines(auth: AuthContext, query: BankLinesQuery): Promise<BookLineDto[]> {
  await bankAccount(db, auth.companyId, query.accountId);
  const rows = await repo.bookLines(db, auth.companyId, query);
  return rows.filter((r) => query.unmatched !== 'true' || !r.matchId).map(bookDto);
}

/** Imported (from a bank file) or typed statement lines; never dated in the future or in a locked month. */
export async function addStatementLines(auth: AuthContext, input: AddStatementLinesRequest): Promise<StatementLineDto[]> {
  need(auth, RECONCILE, 'Bank statements are kept by the Accountant');
  const today = companyToday();
  const ids = await withTransaction(txContext(auth, `bank statement lines (${input.source.toLowerCase()})`), async (tx) => {
    await bankAccount(tx, auth.companyId, input.accountId);
    const locked = await repo.lockedThrough(tx, input.accountId);
    const out: string[] = [];
    for (const [i, l] of input.lines.entries()) {
      if (l.txnDate > today) throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: the date is in the future`, { line: i + 1 });
      assertAfterLock(l.txnDate, locked, `Line ${i + 1}`);
      const id = await repo.insertStatementLine(tx, {
        accountId: input.accountId, txnDate: l.txnDate, description: l.description.trim(), reference: l.reference?.trim() || null,
        amount: m2(l.amount), source: input.source, importRef: input.importRef?.trim() || null, status: 'ACTIVE',
      });
      await recordInitialStatus(tx, StatementLineMoves, { entityId: id, to: 'ACTIVE', actor: auth });
      out.push(id);
    }
    return out;
  });
  return (await repo.statementLines(db, auth.companyId, { accountId: input.accountId, ids })).map(statementDto);
}

/** A wrong statement line is voided (reason), never deleted; a matched line is unmatched first. */
export async function voidStatementLine(auth: AuthContext, id: string, reason: string): Promise<StatementLineDto> {
  need(auth, RECONCILE, 'Bank statements are kept by the Accountant');
  let accountId = '';
  await withTransaction(txContext(auth, `void bank statement line: ${reason}`), async (tx) => {
    accountId = (await repo.accountOfStatementLine(tx, auth.companyId, id)) ?? '';
    if (!accountId) throw new AppError('NOT_FOUND', 'Statement line not found');
    const [line] = await repo.statementLines(tx, auth.companyId, { accountId, ids: [id], lock: true });
    if (!line) throw new AppError('NOT_FOUND', 'Statement line not found');
    if (line.status !== 'ACTIVE') throw new AppError('INVALID_TRANSITION', 'The statement line is already voided');
    if (line.matchId) throw new AppError('IN_USE', 'The statement line is matched; undo the match first');
    assertAfterLock(line.txnDate, await repo.lockedThrough(tx, accountId), 'The statement line');
    await transition(tx, StatementLineMoves, { entityId: id, to: 'VOIDED', actor: auth, reason, alsoSet: { void_reason: reason } });
  });
  const [row] = await repo.statementLines(db, auth.companyId, { accountId, ids: [id] });
  return statementDto(row!);
}

// ---------------------------------------------------------------- matching

/** Upper-case letters and digits only, for comparing references. */
export const normalise = (v: string | null | undefined) => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Does a book line's reference appear in the statement line's reference or description? (4+ characters) */
export function referencesMatch(statement: { reference: string | null; description: string }, references: string[]): boolean {
  const text = normalise(`${statement.reference ?? ''} ${statement.description}`);
  const ref = normalise(statement.reference);
  return references.some((r) => {
    const n = normalise(r);
    return n.length >= 4 && (text.includes(n) || (ref.length >= 4 && n.includes(ref)));
  });
}

async function createMatch(tx: Tx, auth: AuthContext, accountId: string, kind: 'AUTO' | 'MANUAL',
  statement: { id: string; txnDate: string }[], book: { journalLineId: string; entryDate: string }[]): Promise<string> {
  const matchDate = [...statement.map((s) => s.txnDate), ...book.map((b) => b.entryDate)].sort().at(-1)!;
  const matchId = await repo.insertMatch(tx, { accountId, kind, matchDate });
  await recordInitialStatus(tx, MatchMoves, { entityId: matchId, to: 'ACTIVE', actor: auth });
  await repo.insertMatchLines(tx, matchId, statement.map((s) => s.id), book.map((b) => b.journalLineId));
  return matchId;
}

/**
 * Auto-match (amount + reference): an unmatched statement line and an unmatched book line of the same signed amount
 * whose reference (journal number, receipt / payment number, bank reference, LC advice) appears in the statement
 * line, when each is the other's only candidate. Also pairs a reversed entry's line with its reversal's line.
 */
export async function autoMatch(auth: AuthContext, accountId: string): Promise<{ matched: number; reversalPairs: number }> {
  need(auth, RECONCILE, 'Matching is done by the Accountant');
  return withTransaction(txContext(auth, 'bank auto-match'), async (tx) => {
    await bankAccount(tx, auth.companyId, accountId);
    await repo.lockAccountForMatching(tx, accountId);
    const locked = await repo.lockedThrough(tx, accountId);
    const statement = (await repo.statementLines(tx, auth.companyId, { accountId })).filter((s) => s.status === 'ACTIVE' && !s.matchId);
    const book = (await repo.bookLines(tx, auth.companyId, { accountId })).filter((b) => !b.matchId);
    const candidates = new Map(statement.map((s) => [s.id, book.filter((b) => D(b.amount).eq(s.amount) && referencesMatch(s, b.references))]));
    const used = new Set<string>();
    let matched = 0;
    for (const s of statement) {
      const c = candidates.get(s.id)!;
      if (c.length !== 1) continue;
      const b = c[0]!;
      const rivals = statement.filter((o) => candidates.get(o.id)!.some((x) => x.journalLineId === b.journalLineId));
      if (rivals.length !== 1 || used.has(b.journalLineId)) continue;
      const date = s.txnDate > b.entryDate ? s.txnDate : b.entryDate;
      if (locked && date <= locked) continue;
      await createMatch(tx, auth, accountId, 'AUTO', [s], [b]);
      used.add(b.journalLineId);
      matched += 1;
    }
    let reversalPairs = 0;
    for (const r of book.filter((b) => b.reversalOf && !used.has(b.journalLineId))) {
      const original = book.find((o) => o.entryId === r.reversalOf && !used.has(o.journalLineId) && D(o.amount).plus(r.amount).isZero());
      if (!original) continue;
      const date = r.entryDate > original.entryDate ? r.entryDate : original.entryDate;
      if (locked && date <= locked) continue;
      await createMatch(tx, auth, accountId, 'AUTO', [], [original, r]);
      used.add(r.journalLineId);
      used.add(original.journalLineId);
      reversalPairs += 1;
    }
    return { matched, reversalPairs };
  });
}

/** Manual match: any unmatched statement and book lines of the account whose totals agree (one side may be empty
 * when the other nets to zero, e.g. a payment and its reversal). */
export async function manualMatch(auth: AuthContext, input: ManualMatchRequest): Promise<{ matchId: string }> {
  need(auth, RECONCILE, 'Matching is done by the Accountant');
  const matchId = await withTransaction(txContext(auth, 'bank manual match'), async (tx) => {
    await bankAccount(tx, auth.companyId, input.accountId);
    await repo.lockAccountForMatching(tx, input.accountId);
    const sIds = [...new Set(input.statementLineIds)];
    const jIds = [...new Set(input.journalLineIds)];
    const statement = sIds.length ? await repo.statementLines(tx, auth.companyId, { accountId: input.accountId, ids: sIds }) : [];
    const book = jIds.length ? await repo.bookLines(tx, auth.companyId, { accountId: input.accountId, ids: jIds }) : [];
    if (statement.length !== sIds.length || book.length !== jIds.length) {
      throw new AppError('VALIDATION_FAILED', 'Every line must be a statement line or posted book line of this bank account');
    }
    if (statement.some((s) => s.status !== 'ACTIVE')) throw new AppError('VALIDATION_FAILED', 'A voided statement line cannot be matched');
    if (statement.some((s) => s.matchId) || book.some((b) => b.matchId)) throw new AppError('IN_USE', 'A line is already matched; undo that match first');
    const bank = statement.reduce((t, s) => t.plus(s.amount), D(0));
    const books = book.reduce((t, b) => t.plus(b.amount), D(0));
    if (!bank.eq(books)) {
      throw new AppError('MATCH_AMOUNT_MISMATCH', `Statement lines total ${m2(bank)} but book lines total ${m2(books)}`, { statement: m2(bank), book: m2(books) });
    }
    const date = [...statement.map((s) => s.txnDate), ...book.map((b) => b.entryDate)].sort().at(-1)!;
    assertAfterLock(date, await repo.lockedThrough(tx, input.accountId), 'The match (its latest line)');
    return createMatch(tx, auth, input.accountId, 'MANUAL', statement, book);
  });
  return { matchId };
}

export async function undoMatch(auth: AuthContext, id: string, reason: string): Promise<{ matchId: string; status: BankMatchStatus }> {
  need(auth, RECONCILE, 'Matching is done by the Accountant');
  await withTransaction(txContext(auth, `undo bank match: ${reason}`), async (tx) => {
    const match = await repo.findMatch(tx, auth.companyId, id, true);
    if (!match) throw new AppError('NOT_FOUND', 'Match not found');
    if (match.status !== 'ACTIVE') throw new AppError('INVALID_TRANSITION', 'The match is already undone');
    assertAfterLock(match.matchDate, await repo.lockedThrough(tx, match.accountId), 'The match');
    await transition(tx, MatchMoves, { entityId: id, to: 'UNDONE', actor: auth, reason });
    await repo.deactivateMatchLines(tx, id);
  });
  return { matchId: id, status: 'UNDONE' };
}

// ---------------------------------------------------------------- reconciliations

async function recDtos(q: Queryable, rows: Awaited<ReturnType<typeof repo.reconciliations>>): Promise<ReconciliationDto[]> {
  const names = await userNames(q, rows.flatMap((r) => (r.lockedBy ? [r.lockedBy] : [])));
  return rows.map((r) => ({
    id: r.id, accountId: r.accountId, accountCode: r.accountCode, accountName: r.accountName, month: r.month,
    statementOpening: m2(r.statementOpening), statementClosing: m2(r.statementClosing), status: r.status,
    bookBalance: r.bookBalance === null ? null : m2(r.bookBalance), lockedBy: r.lockedBy ? (names.get(r.lockedBy) ?? '') : null,
    lockedAt: r.lockedAt?.toISOString() ?? null, notes: r.notes,
  }));
}

export async function listReconciliations(auth: AuthContext, query: ReconciliationQuery): Promise<ReconciliationDto[]> {
  return recDtos(db, await repo.reconciliations(db, auth.companyId, query));
}

async function getReconciliation(q: Queryable, auth: AuthContext, id: string): Promise<ReconciliationDto> {
  const [dto] = await recDtos(q, await repo.reconciliations(q, auth.companyId, { id }));
  if (!dto) throw new AppError('NOT_FOUND', 'Reconciliation not found');
  return dto;
}

/** Opening balance: the previous reconciliation's closing; only an account's first states its own. */
async function openingFor(q: Queryable, accountId: string, month: string, given: string | null | undefined): Promise<string> {
  const prev = await repo.previousReconciliation(q, accountId, month);
  if (prev) {
    if (given !== null && given !== undefined && !D(given).eq(prev.statementClosing)) {
      throw new AppError('VALIDATION_FAILED', `The opening balance is the previous month's closing balance (${m2(prev.statementClosing)})`, { field: 'statementOpening' });
    }
    return m2(prev.statementClosing);
  }
  if (given === null || given === undefined) {
    throw new AppError('VALIDATION_FAILED', "Enter the statement's opening balance for this account's first reconciliation", { field: 'statementOpening' });
  }
  return m2(given);
}

export async function createReconciliation(auth: AuthContext, input: CreateReconciliationRequest): Promise<ReconciliationDto> {
  need(auth, RECONCILE, 'Reconciliations are prepared by the Accountant');
  const id = await withTransaction(txContext(auth, 'bank reconciliation'), async (tx) => {
    await bankAccount(tx, auth.companyId, input.accountId);
    if (input.month > companyToday()) throw new AppError('VALIDATION_FAILED', 'The month has not started', { field: 'month' });
    assertAfterLock(monthEnd(input.month), await repo.lockedThrough(tx, input.accountId), 'The reconciliation month');
    if ((await repo.reconciliations(tx, auth.companyId, { accountId: input.accountId })).some((r) => r.month === input.month)) {
      throw new AppError('ALREADY_EXISTS', 'This account already has a reconciliation for the month');
    }
    const recId = await repo.insertReconciliation(tx, {
      accountId: input.accountId, month: input.month, status: 'OPEN',
      statementOpening: await openingFor(tx, input.accountId, input.month, input.statementOpening),
      statementClosing: m2(input.statementClosing), notes: input.notes?.trim() || null,
    });
    await recordInitialStatus(tx, ReconciliationMoves, { entityId: recId, to: 'OPEN', actor: auth });
    return recId;
  });
  return getReconciliation(db, auth, id);
}

export async function updateReconciliation(auth: AuthContext, id: string, input: UpdateReconciliationRequest): Promise<ReconciliationDto> {
  need(auth, RECONCILE, 'Reconciliations are prepared by the Accountant');
  await withTransaction(txContext(auth, 'change bank reconciliation balances'), async (tx) => {
    const rec = await repo.lockReconciliation(tx, auth.companyId, id);
    if (!rec) throw new AppError('NOT_FOUND', 'Reconciliation not found');
    if (rec.status !== 'OPEN') throw new AppError('RECONCILIATION_LOCKED', 'A locked reconciliation never changes');
    await repo.updateReconciliation(tx, id, {
      statementOpening: await openingFor(tx, rec.accountId, rec.month, input.statementOpening ?? rec.statementOpening),
      statementClosing: m2(input.statementClosing),
      notes: input.notes?.trim() || null,
    });
  });
  return getReconciliation(db, auth, id);
}

async function buildStatement(q: Queryable, auth: AuthContext, rec: ReconciliationDto): Promise<ReconciliationStatementDto> {
  const end = monthEnd(rec.month);
  const [figures, cleared, statement, book, prev] = await Promise.all([
    repo.recFigures(q, rec.accountId, rec.month),
    repo.clearedAsOf(q, rec.accountId, end),
    repo.statementLines(q, auth.companyId, { accountId: rec.accountId, to: end }),
    repo.bookLines(q, auth.companyId, { accountId: rec.accountId, to: end }),
    repo.previousReconciliation(q, rec.accountId, rec.month),
  ]);
  const unclearedBook = book.filter((b) => !cleared.journal.has(b.journalLineId)).map((b) => ({ ...bookDto(b), matchId: b.matchId }));
  const unclearedStatement = statement.filter((s) => s.status === 'ACTIVE' && !cleared.statement.has(s.id)).map(statementDto);
  const sum = (v: { amount: string }[]) => v.reduce((t, x) => t.plus(x.amount), D(0));
  // Same figures as the database's lock check (fin.bank_rec_figures); the lists are its items.
  if (!sum(unclearedBook).eq(figures.unclearedBook) || !sum(unclearedStatement).eq(figures.unclearedStatement)) {
    throw new Error('bank reconciliation: item lists disagree with fin.bank_rec_figures');
  }
  const bank = D(rec.statementClosing);
  const adjustedBank = bank.plus(figures.unclearedBook);
  const adjustedBook = D(figures.bookBalance).plus(figures.unclearedStatement);
  const computedClosing = D(rec.statementOpening).plus(figures.monthStatement);
  const problems: string[] = [];
  if (rec.status === 'LOCKED') problems.push('The month is locked');
  if (end >= companyToday()) problems.push('The month has not ended');
  if (prev && prev.status !== 'LOCKED') problems.push('The previous month is not locked');
  if (!computedClosing.eq(bank)) problems.push(`Opening ${m2(rec.statementOpening)} + statement lines ${m2(figures.monthStatement)} = ${m2(computedClosing)}, not the closing balance ${m2(bank)}: a statement line is missing or wrong`);
  if (!adjustedBank.eq(adjustedBook)) problems.push(`Adjusted bank ${m2(adjustedBank)} differs from adjusted book ${m2(adjustedBook)}`);
  return {
    reconciliation: rec,
    monthEnd: end,
    statementLinesTotal: m2(figures.monthStatement),
    statementComputedClosing: m2(computedClosing),
    bankBalance: m2(bank),
    depositsInTransit: unclearedBook.filter((b) => D(b.amount).gt(0)),
    outstandingPayments: unclearedBook.filter((b) => D(b.amount).lt(0)),
    adjustedBankBalance: m2(adjustedBank),
    bookBalance: m2(figures.bookBalance),
    unbookedReceipts: unclearedStatement.filter((s) => D(s.amount).gt(0)),
    unbookedPayments: unclearedStatement.filter((s) => D(s.amount).lt(0)),
    adjustedBookBalance: m2(adjustedBook),
    difference: m2(adjustedBank.minus(adjustedBook)),
    canLock: problems.length === 0,
    problems,
  };
}

export async function reconciliationStatement(auth: AuthContext, id: string): Promise<ReconciliationStatementDto> {
  return buildStatement(db, auth, await getReconciliation(db, auth, id));
}

/** Lock a reconciled month (Finance Manager, e-signature APPROVED); refused with the statement's first problem. */
export async function lockReconciliation(auth: AuthContext, id: string, input: LockReconciliationRequest, meta: RequestMeta): Promise<ReconciliationStatementDto> {
  need(auth, LOCK, 'A reconciled month is locked by the Finance Manager');
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Locking a reconciliation needs the meaning APPROVED');
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, `lock bank reconciliation: ${input.signature.reason}`), async (tx) => {
    const row = await repo.lockReconciliation(tx, auth.companyId, id);
    if (!row) throw new AppError('NOT_FOUND', 'Reconciliation not found');
    if (row.status !== 'OPEN') throw new AppError('RECONCILIATION_LOCKED', 'The month is already locked');
    await repo.lockAccountForMatching(tx, row.accountId);
    const statement = await buildStatement(tx, auth, await getReconciliation(tx, auth, id));
    if (!statement.canLock) {
      const first = statement.problems[0]!;
      const code = /previous month/.test(first) ? 'INVALID_TRANSITION' : /not ended/.test(first) ? 'VALIDATION_FAILED' : 'RECONCILIATION_NOT_BALANCED';
      throw new AppError(code, first, { problems: statement.problems });
    }
    const signature = await recordSignature(tx, proof, { table: REC_TABLE, id }, ['APPROVED']);
    await transition(tx, ReconciliationMoves, {
      entityId: id, to: 'LOCKED', actor: auth, signature, reason: input.signature.reason,
      alsoSet: { book_balance: statement.bookBalance, locked_by: auth.userId, locked_at: new Date().toISOString(), esign_id: signature.id },
    });
  });
  return reconciliationStatement(auth, id);
}
