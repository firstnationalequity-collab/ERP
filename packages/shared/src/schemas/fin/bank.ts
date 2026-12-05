// Bank reconciliation (/api/v1/fin/bank/*; FIN-02, owner 2026-12-05; 0108). Statement lines per bank account (+ money
// in, − money out), matched to posted book lines of that account; a reconciliation per account and month compares the
// bank and book balances with their reconciling items; a reconciled month is locked by the Finance Manager.
import { z } from 'zod';
import type { BankMatchStatus, BankReconciliationStatus, BankStatementLineStatus } from '../../enums';
import { decimalString } from '../master/masters';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const month = z.string().regex(/^\d{4}-\d{2}-01$/, 'Month: YYYY-MM-01');
/** Signed money NUMERIC(18,2): + received into the bank, − paid out. */
const signedMoney = (label: string) => z.string().trim().regex(/^-?\d{1,16}(\.\d{1,2})?$/, `${label}: up to 2 decimals`);

export const StatementLineInput = z.object({
  txnDate: isoDate,
  description: z.string().trim().min(1).max(300),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  amount: signedMoney('Amount').refine((v) => /[1-9]/.test(v), 'Amount cannot be zero'),
}).strict();
export type StatementLineInput = z.infer<typeof StatementLineInput>;

export const AddStatementLinesRequest = z.object({
  accountId: id,
  source: z.enum(['IMPORT', 'MANUAL']),
  /** File name or statement number the lines came from. */
  importRef: z.string().trim().min(1).max(200).nullable().optional(),
  lines: z.array(StatementLineInput).min(1).max(2000),
}).strict();
export type AddStatementLinesRequest = z.infer<typeof AddStatementLinesRequest>;

export const VoidStatementLineRequest = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export type VoidStatementLineRequest = z.infer<typeof VoidStatementLineRequest>;

export const BankLinesQuery = z.object({
  accountId: id,
  from: isoDate.optional(),
  to: isoDate.optional(),
  unmatched: z.enum(['true', 'false']).optional(),
}).strict();
export type BankLinesQuery = z.infer<typeof BankLinesQuery>;

export const ManualMatchRequest = z.object({
  accountId: id,
  statementLineIds: z.array(id).max(200),
  journalLineIds: z.array(id).max(200),
}).strict().refine((v) => v.statementLineIds.length + v.journalLineIds.length > 0, 'Choose the lines to match');
export type ManualMatchRequest = z.infer<typeof ManualMatchRequest>;

export const AutoMatchRequest = z.object({ accountId: id }).strict();
export type AutoMatchRequest = z.infer<typeof AutoMatchRequest>;

export const UndoMatchRequest = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
export type UndoMatchRequest = z.infer<typeof UndoMatchRequest>;

export const CreateReconciliationRequest = z.object({
  accountId: id,
  month,
  /** Only for an account's first reconciliation; later ones open at the previous closing balance. */
  statementOpening: signedMoney('Opening balance').nullable().optional(),
  statementClosing: signedMoney('Closing balance'),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
}).strict();
export type CreateReconciliationRequest = z.infer<typeof CreateReconciliationRequest>;

export const UpdateReconciliationRequest = z.object({
  statementOpening: signedMoney('Opening balance').nullable().optional(),
  statementClosing: signedMoney('Closing balance'),
  notes: z.string().trim().min(1).max(500).nullable().optional(),
}).strict();
export type UpdateReconciliationRequest = z.infer<typeof UpdateReconciliationRequest>;

export const LockReconciliationRequest = z.object({ signature: ESignRequest }).strict();
export type LockReconciliationRequest = z.infer<typeof LockReconciliationRequest>;

export const ReconciliationQuery = z.object({ accountId: id.optional() }).strict();
export type ReconciliationQuery = z.infer<typeof ReconciliationQuery>;

export interface BankAccountDto {
  id: string;
  code: string;
  name: string;
  lockedThrough: string | null;
}

export interface StatementLineDto {
  id: string;
  accountId: string;
  txnDate: string;
  description: string;
  reference: string | null;
  amount: string;
  source: 'IMPORT' | 'MANUAL';
  importRef: string | null;
  status: BankStatementLineStatus;
  voidReason: string | null;
  matchId: string | null;
}

export interface BookLineDto {
  journalLineId: string;
  entryId: string;
  docNo: string;
  entryDate: string;
  sourceType: string;
  narration: string;
  /** debit − credit on the bank account: + into the bank, − out. */
  amount: string;
  references: string[];
  matchId: string | null;
}

export interface BankMatchDto {
  id: string;
  kind: 'AUTO' | 'MANUAL';
  status: BankMatchStatus;
  matchDate: string;
}

export interface ReconciliationDto {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  month: string;
  statementOpening: string;
  statementClosing: string;
  status: BankReconciliationStatus;
  bookBalance: string | null;
  lockedBy: string | null;
  lockedAt: string | null;
  notes: string | null;
}

/** Reconciliation statement as at the month end. */
export interface ReconciliationStatementDto {
  reconciliation: ReconciliationDto;
  monthEnd: string;
  /** Statement: opening + the month's lines; must equal the closing balance. */
  statementLinesTotal: string;
  statementComputedClosing: string;
  bankBalance: string;
  /** Book lines not on the statement yet: deposits in transit (+) and outstanding payments (−). */
  depositsInTransit: BookLineDto[];
  outstandingPayments: BookLineDto[];
  adjustedBankBalance: string;
  bookBalance: string;
  /** Statement lines not in the books yet: receipts (+) and charges / debits (−). */
  unbookedReceipts: StatementLineDto[];
  unbookedPayments: StatementLineDto[];
  adjustedBookBalance: string;
  difference: string;
  canLock: boolean;
  problems: string[];
}
