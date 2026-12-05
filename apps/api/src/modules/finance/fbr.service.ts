import { FbrStatus, type FbrListQuery, type FbrQueueRow, type FbrSubmissionDto, type Page, type ReconcileFbrRequest } from '@albert/shared';
import type { RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { txContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { defineTransitions, recordInitialStatus, systemActor, transition, type Actor } from '../../core/transition/transition';
import { buildFbrPayload } from './fbr-payload';
import { FbrSubmissionError, fbrRuntime, redactFbr, type FbrRuntime, type FbrPayload } from './fbr-client';
import * as repo from './fbr.repo';
import { document } from './ar.repo';
import { ensureCurrentPdf } from './ar-pdf-versions.service';
import { logger } from '../../core/logger';

const RETRY = 'fin.fbr.retry';
const TABLE = 'fin.fbr_submissions';
const moves = defineTransitions<FbrStatus>({ entityTable: TABLE, statuses: FbrStatus, moves: [
  { from: 'PENDING', to: 'SUBMITTED', permission: 'SYSTEM' },
  { from: 'PENDING', to: 'FAILED', permission: 'SYSTEM', reasonRequired: true },
  { from: 'FAILED', to: 'PENDING', permission: 'SYSTEM' },
] });
// The transition engine requires one creation move per permitted entry point.
const invoiceQueueMoves = defineTransitions<FbrStatus>({ ...moves, moves: [{ from: null, to: 'PENDING', permission: 'fin.invoice.manage' }] });
const creditQueueMoves = defineTransitions<FbrStatus>({ ...moves, moves: [{ from: null, to: 'PENDING', permission: 'fin.credit_note.approve' }] });
const manualMoves = defineTransitions<FbrStatus>({ entityTable: TABLE, statuses: FbrStatus, moves: [
  { from: 'FAILED', to: 'PENDING', permission: RETRY, reasonRequired: true },
] });
// Review of PR #7 (0072): an ambiguous outcome is reconciled against PRAL by the Finance Manager, e-signed.
const reconcileMoves = defineTransitions<FbrStatus>({ entityTable: TABLE, statuses: FbrStatus, moves: [
  { from: 'FAILED', to: 'SUBMITTED', permission: RETRY, esign: ['REVIEWED'], reasonRequired: true },
  { from: 'FAILED', to: 'PENDING', permission: RETRY, esign: ['REVIEWED'], reasonRequired: true },
] });

function channel(runtime: FbrRuntime) {
  return runtime.mode === 'off' || !runtime.client ? null : { mode: runtime.mode, connector: runtime.client.connector };
}

export async function enqueueFbr(tx: Tx, actor: Actor, documentId: string, credit = false, runtime = fbrRuntime) {
  const active = channel(runtime);
  if (!active) return;
  if ((await document(tx, actor.companyId, documentId))?.origin === 'OPENING') return;
  const row = await repo.insertSubmission(tx, documentId, active);
  if (row) await recordInitialStatus(tx, credit ? creditQueueMoves : invoiceQueueMoves, { entityId: row.id, to: 'PENDING', actor });
}

function dto(row: repo.FbrRow): FbrSubmissionDto {
  return {
    id: row.id, documentId: row.documentId, mode: row.mode, connector: row.connector, status: row.status,
    attempts: row.attempts, fbrInvoiceNo: row.fbrInvoiceNo, error: row.error,
    needsReconciliation: row.needsReconciliation, nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
  };
}

export async function documentSubmission(q: Queryable, companyId: string, docId: string) {
  const row = await repo.forDocument(q, companyId, docId);
  return row ? dto(row) : null;
}

export async function listFbr(auth: AuthContext, input: FbrListQuery): Promise<Page<FbrQueueRow>> {
  if (input.from && input.to && input.from > input.to) throw new AppError('VALIDATION_FAILED', 'Start date is after end date');
  const { rows, total } = await repo.list(db, auth.companyId, input);
  return {
    items: rows.flatMap(({ row, docDate, docNo, kind }) => kind === 'CUSTOMER_RECEIPT' ? [] : [{ ...dto(row), docDate, docNo, kind }]),
    total, page: input.page, pageSize: input.pageSize,
  };
}

export async function retryFbr(auth: AuthContext, id: string, runtime = fbrRuntime) {
  if (!auth.permissions.has(RETRY)) throw new AppError('FORBIDDEN', 'Finance Manager permission is required to retry');
  return withTransaction(txContext(auth, 'Retry FBR submission'), async (tx) => {
    const row = await repo.findSubmission(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'FBR submission not found');
    const active = channel(runtime);
    if (!active || active.mode !== row.mode || active.connector !== row.connector || row.status !== 'FAILED' || row.needsReconciliation) {
      throw new AppError('INVALID_TRANSITION', 'This submission cannot be retried in the current mode or needs PRAL reconciliation');
    }
    await transition(tx, manualMoves, {
      entityId: row.id, to: 'PENDING', actor: auth, reason: 'Finance requested a retry',
      alsoSet: { error: null, next_attempt_at: new Date().toISOString() },
    });
    return dto((await repo.findSubmission(tx, auth.companyId, id))!);
  });
}

/**
 * Resolve a submission whose outcome PRAL never confirmed. ACCEPTED records the FBR number found in PRAL (no new
 * HTTP call); NOT_RECEIVED sends it again once. Never touches the AR document or the GL.
 */
export async function reconcileFbr(auth: AuthContext, id: string, input: ReconcileFbrRequest, meta: RequestMeta, runtime = fbrRuntime) {
  if (!auth.permissions.has(RETRY)) throw new AppError('FORBIDDEN', 'Finance Manager permission is required to reconcile');
  if (input.signature.meaning !== 'REVIEWED') throw new AppError('VALIDATION_FAILED', 'Sign the reconciliation as REVIEWED');
  const proof = await verifySignature(auth, input.signature, meta);
  const documentId = await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const row = await repo.findSubmission(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'FBR submission not found');
    if (row.status !== 'FAILED' || !row.needsReconciliation) {
      throw new AppError('INVALID_TRANSITION', 'Only a submission whose outcome PRAL did not confirm is reconciled');
    }
    const active = channel(runtime);
    if (input.outcome === 'NOT_RECEIVED' && (!active || active.mode !== row.mode || active.connector !== row.connector)) {
      throw new AppError('INVALID_TRANSITION', 'Resending needs the FBR channel this submission was made on');
    }
    const signature = await recordSignature(tx, proof, { table: TABLE, id: row.id }, ['REVIEWED']);
    await transition(tx, reconcileMoves, input.outcome === 'ACCEPTED'
      ? { entityId: row.id, to: 'SUBMITTED', actor: auth, reason: proof.reason, signature, alsoSet: {
        fbr_invoice_no: input.fbrInvoiceNo, error: null, needs_reconciliation: 'false', next_attempt_at: null, dispatched_at: null,
        response: JSON.stringify({ reconciled: true, outcome: 'ACCEPTED', fbrInvoiceNo: input.fbrInvoiceNo }) } }
      : { entityId: row.id, to: 'PENDING', actor: auth, reason: proof.reason, signature, alsoSet: {
        error: null, needs_reconciliation: 'false', dispatched_at: null, next_attempt_at: new Date().toISOString() } });
    return row.documentId;
  });
  if (input.outcome === 'ACCEPTED') await refreshPdf({ id, companyId: auth.companyId }, documentId);
  return dto((await repo.findSubmission(db, auth.companyId, id))!);
}

export function dueFbr(runtime = fbrRuntime) {
  const active = channel(runtime);
  return active ? repo.due(db, active) : Promise.resolve([]);
}

type Job = { id: string; companyId: string };
const MAX_ATTEMPTS = 5;
const CLAIM_TIMEOUT = 5 * 60_000;
const backoff = (attempt: number) => Math.min(3600_000, 60_000 * (2 ** (attempt - 1)));

async function fail(tx: Tx, actor: Actor, row: repo.FbrRow, error: FbrSubmissionError, now: Date) {
  const message = String(redactFbr(error.message));
  await transition(tx, moves, {
    entityId: row.id, to: 'FAILED', actor, reason: message,
    alsoSet: {
      error: message, response: error.raw === undefined ? null : JSON.stringify(redactFbr(error.raw)),
      needs_reconciliation: error.disposition === 'unknown' ? 'true' : 'false', dispatched_at: null,
      next_attempt_at: error.disposition === 'retry' && row.attempts < MAX_ATTEMPTS
        ? new Date(now.getTime() + backoff(row.attempts)).toISOString() : null,
    },
  });
}

type Claim = { kind: 'pdf'; documentId: string } | { kind: 'submit'; row: repo.FbrRow; payload: FbrPayload };

async function claim(job: Job, actor: Actor, runtime: FbrRuntime, now: Date): Promise<Claim | null> {
  return withTransaction(txContext(actor), async (tx) => {
    let row = await repo.findSubmission(tx, job.companyId, job.id, true);
    const active = channel(runtime);
    if (!row || !active || row.mode !== active.mode || row.connector !== active.connector) return null;
    if (row.status === 'SUBMITTED') return { kind: 'pdf', documentId: row.documentId };
    if (row.dispatchedAt) {
      if (now.getTime() - row.dispatchedAt.getTime() >= CLAIM_TIMEOUT) {
        await fail(tx, actor, row, new FbrSubmissionError('Submission stopped before its outcome was recorded. Reconcile in PRAL before retrying.', 'unknown'), now);
      }
      return null;
    }
    if (!row.nextAttemptAt || row.nextAttemptAt > now) return null;
    if (row.status === 'FAILED') await transition(tx, moves, {
      entityId: row.id, to: 'PENDING', actor, alsoSet: { error: null },
    });
    row = await repo.countAttempt(tx, row.id);
    try {
      const doc = await document(tx, row.companyId, row.documentId);
      const original = doc?.invoiceId ? await repo.forDocument(tx, row.companyId, doc.invoiceId) : undefined;
      const originalFbrNo = original?.mode === row.mode && original?.connector === row.connector ? original.fbrInvoiceNo : null;
      const payload = await buildFbrPayload(tx, row, originalFbrNo);
      await repo.beginDispatch(tx, row.id, now, redactFbr(payload));
      return { kind: 'submit', row, payload };
    } catch (error) {
      if (!(error instanceof FbrSubmissionError)) throw error;
      await fail(tx, actor, row, error, now);
      return null;
    }
  });
}

/** Persist the claim before HTTP. An interrupted or ambiguous POST must be reconciled to avoid duplicate issuance. */
export async function runFbrSubmission(job: Job, runtime = fbrRuntime, now = new Date()) {
  const actor = systemActor(job.companyId);
  if (!runtime.client || runtime.mode === 'off') return;
  const claimed = await claim(job, actor, runtime, now);
  if (!claimed) return;
  if (claimed.kind === 'pdf') {
    await refreshPdf(job, claimed.documentId);
    return;
  }
  let result: Awaited<ReturnType<NonNullable<FbrRuntime['client']>['submitInvoice']>>;
  try {
    result = await runtime.client.submitInvoice(claimed.payload);
    if (!/^[A-Za-z0-9-]{1,100}$/.test(result.fbrInvoiceNo) || redactFbr(result.fbrInvoiceNo) !== result.fbrInvoiceNo) {
      throw new FbrSubmissionError('The connector returned no valid invoice number', 'unknown', result.raw);
    }
  } catch (err) {
    const error = err instanceof FbrSubmissionError ? err : new FbrSubmissionError('FBR submission outcome is unknown', 'unknown');
    await withTransaction(txContext(actor), async (tx) => {
      const row = await repo.findSubmission(tx, job.companyId, job.id, true);
      if (row?.status === 'PENDING' && row.dispatchedAt && row.attempts === claimed.row.attempts) await fail(tx, actor, row, error, now);
    });
    return;
  }
  await withTransaction(txContext(actor), async (tx) => {
    const row = await repo.findSubmission(tx, job.companyId, job.id, true);
    if (row?.status !== 'PENDING' || !row.dispatchedAt || row.attempts !== claimed.row.attempts) return;
    await transition(tx, moves, {
      entityId: row.id, to: 'SUBMITTED', actor,
      alsoSet: { fbr_invoice_no: result.fbrInvoiceNo, response: JSON.stringify(redactFbr(result.raw) ?? {}),
        error: null, next_attempt_at: null, dispatched_at: null },
    });
  });
  await refreshPdf(job, claimed.row.documentId);
}

async function refreshPdf(job: Job, documentId: string) {
  try {
    await ensureCurrentPdf(job.companyId, documentId);
  } catch {
    // The outbox also picks up submitted documents with a stale PDF, without making another HTTP call.
    logger.warn({ submissionId: job.id }, 'FBR PDF generation will be retried');
  }
}
