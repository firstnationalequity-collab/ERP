// Fiscal periods (rule 11; docs/architecture.md §5, §7.1). Monthly, fiscal year July–June.
// Status OPEN ⇄ CLOSED only through core/transition, with a reason; reopening also needs an e-signature,
// and periods close / reopen in order (owner Q2, Q3; 0022). Posting services call
// assertPeriodOpen inside their transaction; posting tables also attach core.require_open_period.
import { createHash } from 'node:crypto';
import {
  FiscalPeriodStatus,
  type PeriodCloseChecklist,
  fiscalYearStarting,
  monthlyPeriods,
  type FiscalPeriodDto,
  type PeriodReopenRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../errors';
import { txContext, type AuthContext, type RequestMeta } from '../auth/auth.service';
import { recordSignature, verifySignature } from '../esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../transition/transition';
import * as repo from './settings.repo';

export const FiscalPeriodMoves = defineTransitions<FiscalPeriodStatus>({
  entityTable: 'core.fiscal_periods',
  statuses: FiscalPeriodStatus,
  moves: [
    { from: null, to: 'OPEN', permission: 'core.period.manage' },
    { from: 'OPEN', to: 'CLOSED', permission: 'core.period.close', reasonRequired: true },
    // Owner Q2 (2026-11-19): Finance Manager e-signature + reason (the signature's reason).
    { from: 'CLOSED', to: 'OPEN', permission: 'core.period.close', esign: ['APPROVED'], reasonRequired: true },
  ],
});

function toDto(row: repo.FiscalPeriodRow): FiscalPeriodDto {
  return {
    id: row.id,
    fiscalYear: row.fiscalYear,
    periodNo: row.periodNo,
    name: row.name,
    startDate: row.startDate,
    endDate: row.endDate,
    status: row.status,
  };
}

/** Rule 11, for posting services: refuse a posting date outside an OPEN period. Use inside the posting tx. */
export async function assertPeriodOpen(tx: Tx, postingDate: string): Promise<void> {
  await repo.assertPeriodOpen(tx, postingDate);
}

/** For posting services (e.g. the depreciation run, 0091): one period of the company. */
export async function periodById(q: Queryable, companyId: string, id: string): Promise<FiscalPeriodDto | undefined> {
  const row = await repo.findPeriod(q, companyId, id);
  return row ? toDto(row) : undefined;
}

export async function listPeriods(auth: AuthContext, fiscalYear?: string): Promise<FiscalPeriodDto[]> {
  return (await repo.listPeriods(db, auth.companyId, fiscalYear)).map(toDto);
}

/** Create the 12 monthly periods of the fiscal year starting 1 July `startYear`, all OPEN. */
export async function createFiscalYear(auth: AuthContext, startYear: number): Promise<FiscalPeriodDto[]> {
  const fy = fiscalYearStarting(startYear);
  await withTransaction(txContext(auth, `create fiscal year ${fy.label}`), async (tx) => {
    for (const p of monthlyPeriods(fy)) {
      const id = await repo.insertPeriod(tx, { fiscalYear: fy.label, ...p });
      await recordInitialStatus(tx, FiscalPeriodMoves, { entityId: id, to: 'OPEN', actor: auth });
    }
  });
  return listPeriods(auth, fy.label);
}

/**
 * Owner Q3 (2026-11-19): the CLOSED periods are always the earliest ones, so only the earliest OPEN period
 * closes and only the latest CLOSED period reopens. Checked here for a clear message; 0022 re-checks it.
 */
async function assertInOrder(tx: Tx, companyId: string, period: repo.FiscalPeriodRow, to: FiscalPeriodStatus): Promise<void> {
  if (period.status === to) return; // core/transition reports the invalid move
  const all = await repo.listPeriods(tx, companyId);
  const blocker =
    to === 'CLOSED'
      ? all.find((p) => p.status === 'OPEN' && p.startDate < period.startDate)
      : [...all].reverse().find((p) => p.status === 'CLOSED' && p.startDate > period.startDate);
  if (blocker) {
    throw new AppError(
      'PERIOD_OUT_OF_ORDER',
      to === 'CLOSED'
        ? `${blocker.name} is still open; periods close in order`
        : `${blocker.name} is closed; reopen the latest closed period first`,
      { blocking: blocker.name },
    );
  }
}

async function periodDto(auth: AuthContext, id: string): Promise<FiscalPeriodDto> {
  const row = await repo.findPeriod(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Fiscal period not found');
  return toDto(row);
}

async function loadPeriod(q: Queryable, companyId: string, id: string, lock = false): Promise<repo.FiscalPeriodRow> {
  const period = await repo.findPeriod(q, companyId, id, lock);
  if (!period) throw new AppError('NOT_FOUND', 'Fiscal period not found');
  return period;
}

async function checklist(q: Queryable, period: repo.FiscalPeriodRow): Promise<PeriodCloseChecklist> {
  const blockers = await repo.periodCloseBlockers(q, period.companyId, period.startDate, period.endDate);
  const version = createHash('sha256').update(JSON.stringify([period.id, blockers])).digest('hex');
  return { blockers, version };
}

export async function getCloseChecklist(auth: AuthContext, id: string): Promise<PeriodCloseChecklist> {
  if (!auth.permissions.has('core.period.close')) throw new AppError('FORBIDDEN', 'Period close permission required');
  return checklist(db, await loadPeriod(db, auth.companyId, id));
}

export async function closePeriod(auth: AuthContext, id: string, reason: string, acknowledged = false, checklistVersion?: string): Promise<FiscalPeriodDto> {
  if (!auth.permissions.has('core.period.close')) throw new AppError('FORBIDDEN', 'Period close permission required');
  await withTransaction(txContext(auth, reason), async (tx) => {
    // Postings hold a share lock until commit. Read the checklist after those transactions finish.
    const period = await loadPeriod(tx, auth.companyId, id, true);
    await assertInOrder(tx, auth.companyId, period, 'CLOSED');
    if (period.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Only an open period can be closed');
    const current = await checklist(tx, period);
    // Owner 2026-12-03: unposted documents dated in the period block the close outright (no acknowledgement);
    // open batches with WIP are a warning the closer acknowledges. The database refuses the same (0069).
    const unposted = current.blockers.filter((b) => b.blocking);
    if (unposted.length) {
      throw new AppError('PERIOD_HAS_UNPOSTED', 'Post or cancel the documents dated in this period before closing it', { unposted });
    }
    const warnings = current.blockers.filter((b) => !b.blocking);
    if (warnings.length && (!acknowledged || (checklistVersion && checklistVersion !== current.version))) {
      throw new AppError('ACKNOWLEDGEMENT_REQUIRED', 'Review and acknowledge the open batches with WIP', current);
    }
    const auditReason = warnings.length ? `${reason}\nAcknowledged open batches with WIP: ${JSON.stringify(warnings)}` : reason;
    if (auditReason !== reason) await repo.setCloseAuditReason(tx, auditReason);
    await transition(tx, FiscalPeriodMoves, { entityId: id, to: 'CLOSED', actor: auth, reason: auditReason });
  });
  return periodDto(auth, id);
}

/** Owner Q2 (2026-11-19): reopening changes reported figures, so it needs the Finance Manager's e-signature and a reason. */
export async function reopenPeriod(auth: AuthContext, id: string, input: PeriodReopenRequest, meta: RequestMeta): Promise<FiscalPeriodDto> {
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Reopening a period needs the meaning APPROVED');
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, `reopen period: ${input.signature.reason}`), async (tx) => {
    const period = await loadPeriod(tx, auth.companyId, id);
    await assertInOrder(tx, auth.companyId, period, 'OPEN');
    const signature = await recordSignature(tx, proof, { table: FiscalPeriodMoves.entityTable, id }, ['APPROVED']);
    await transition(tx, FiscalPeriodMoves, { entityId: id, to: 'OPEN', actor: auth, signature });
  });
  return periodDto(auth, id);
}
