// Batch stages, line clearance and resource hours (build-plan M6 task 4; architecture §7.7; owner Q18; 0056).
//   Routing: the formula version's stages are copied to the batch at release (PENDING; copyRouting, called by release).
//   Line clearance (checker step, decisions 2026-12-01): before a stage that requires it, Production clears the line
//   and signs (prod.stage.sign, PERFORMED): CLEARED. IPQA (qa.line_clearance.verify, a different user) signs REVIEWED
//   → VERIFIED, or REJECTED (meaning REJECTED, the signature's reason); after a rejection the line is cleared again.
//   Stage sign (prod.stage.sign, PERFORMED): IN_PROCESS batch, every earlier stage signed (STAGE_OUT_OF_ORDER), no
//   issue of the batch waiting for its dispensing checker (DISPENSING_NOT_VERIFIED, owner 2026-12-01), a verified
//   clearance on the line given when the stage requires one (LINE_CLEARANCE_NOT_VERIFIED), IPC notes when required
//   (IPC_NOTES_REQUIRED); records the line with machine and labour hours (the batch's resource hours, costed in task 6).
//   IPC checks (owner 2026-12-04, PRD-05; 0092): one numeric result per check of the formula stage
//   (IPC_RESULTS_INCOMPLETE), flagged against its inclusive limits; a result outside its limits needs an OPEN deviation
//   of the batch named at sign-off (DEVIATION_REQUIRED / DEVIATION_NOT_OPEN). The results are signed with the stage.
// The DB re-checks each rule (0056).
import { Decimal } from 'decimal.js';
import {
  BatchStageStatus,
  LineClearanceStatus,
  type BatchStageDto,
  type BatchStagesDto,
  type IpcResultDto,
  type CheckLineClearanceRequest,
  type LineClearanceDto,
  type RecordLineClearanceRequest,
  type ResourceHoursDto,
  type SignStageRequest,
} from '@albert/shared';
import { db, withTransaction, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { userNames } from '../../core/access/access.service';
import {
  activeProductionLines,
  formulaStageIpcCheckRefs,
  productionFormulaStages,
  productionLineRefs,
  type ProductionIpcCheckRef,
  type ProductionLineRef,
} from '../masters/production-refs.service';
import { assertOpenDeviationOfBatch, deviationDocNos } from '../qa/deviations.service';
import * as repo from './production.repo';

export const BATCH_STAGE_TABLE = 'prod.batch_stages';
export const LINE_CLEARANCE_TABLE = 'prod.line_clearances';

export const BatchStageMoves = defineTransitions<BatchStageStatus>({
  entityTable: BATCH_STAGE_TABLE,
  statuses: BatchStageStatus,
  moves: [
    // Copied from the routing when the Planner releases the batch.
    { from: null, to: 'PENDING', permission: 'prod.order.manage' },
    { from: 'PENDING', to: 'SIGNED', permission: 'prod.stage.sign', esign: ['PERFORMED'] },
  ],
});

export const LineClearanceMoves = defineTransitions<LineClearanceStatus>({
  entityTable: LINE_CLEARANCE_TABLE,
  statuses: LineClearanceStatus,
  moves: [
    { from: null, to: 'CLEARED', permission: 'prod.stage.sign' },
    { from: 'CLEARED', to: 'VERIFIED', permission: 'qa.line_clearance.verify', esign: ['REVIEWED'] },
    { from: 'CLEARED', to: 'REJECTED', permission: 'qa.line_clearance.verify', esign: ['REJECTED'], reasonRequired: true },
  ],
});

const h4 = (v: string) => new Decimal(v).toFixed(4);
/** What the stage signer signs for: the stage, the line, the hours and the IPC results (with the deviation, if any). */
export const stageSubject = (stageId: string, lineId: string, machine: string, labour: string, ipc: SignStageRequest['ipcResults'] = [], deviationId: string | null = null) => {
  const results = [...ipc].sort((a, b) => Number(a.checkId) - Number(b.checkId)).map((r) => `${r.checkId}=${h4(r.value)}`);
  return `BATCH_STAGE:${stageId}:${lineId}:${h4(machine)}:${h4(labour)}` + (results.length > 0 || deviationId ? `:IPC:${results.join(',')}:DEV:${deviationId ?? ''}` : '');
};

/** Inclusive limits; either may be open. */
export function withinLimits(value: string, lower: string | null, upper: string | null): boolean {
  const v = new Decimal(value);
  return (lower === null || v.gte(lower)) && (upper === null || v.lte(upper));
}
/** What the person clearing the line signs for. */
export const clearanceSubject = (stageId: string, lineId: string) => `LINE_CLEARANCE:${stageId}:${lineId}`;

// ---------------------------------------------------------------- release (called by orders.service)

/** Copy the formula's routing to a batch being released (still PLANNED). Refused when the formula has no stages. */
export async function copyRouting(tx: Tx, auth: AuthContext, order: repo.ProductionOrderRow): Promise<void> {
  const routing = await productionFormulaStages(tx, auth.companyId, order.formulaId);
  if (routing.length === 0) {
    throw new AppError('ROUTING_REQUIRED', `The master formula of batch ${order.batchNo} has no stages; approve a version with its routing`);
  }
  const rows = await repo.insertBatchStages(
    tx,
    routing.map((s) => ({
      orderId: order.id,
      formulaStageId: s.id,
      stageNo: s.stageNo,
      name: s.name,
      lineClearanceRequired: s.lineClearanceRequired,
      ipcRequired: s.ipcRequired,
      status: 'PENDING' as const,
    })),
  );
  for (const r of rows) await recordInitialStatus(tx, BatchStageMoves, { entityId: r.id, to: 'PENDING', actor: auth });
}

// ---------------------------------------------------------------- reads

export async function listStages(auth: AuthContext, orderId: string): Promise<BatchStagesDto> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const stages = await repo.stagesOf(db, order.id);
  const clearances = await repo.clearancesOf(db, order.id);
  const routing = await productionFormulaStages(db, auth.companyId, order.formulaId);
  const checks = await formulaStageIpcCheckRefs(db, auth.companyId, stages.map((s) => s.formulaStageId));
  const results = await repo.ipcResultsOf(db, order.id);
  const devNos = await deviationDocNos(db, auth.companyId, stages.flatMap((s) => (s.ipcDeviationId ? [s.ipcDeviationId] : [])));
  const lineIds = [...stages.flatMap((s) => (s.productionLineId ? [s.productionLineId] : [])), ...clearances.map((c) => c.productionLineId)];
  const lines = await productionLineRefs(db, auth.companyId, lineIds);
  const users = await userNames(db, [
    ...stages.flatMap((s) => (s.signedBy ? [s.signedBy] : [])),
    ...clearances.flatMap((c) => [c.createdBy, ...(c.checkedBy ? [c.checkedBy] : [])]),
  ]);
  const clearanceDto = (c: repo.LineClearanceRow): LineClearanceDto => ({
    id: c.id,
    status: c.status,
    productionLineId: c.productionLineId,
    productionLineCode: lines.get(c.productionLineId)?.code ?? '',
    notes: c.notes,
    clearedBy: c.createdBy,
    clearedByName: users.get(c.createdBy) ?? null,
    clearedAt: c.createdAt.toISOString(),
    checkedBy: c.checkedBy,
    checkedByName: c.checkedBy ? (users.get(c.checkedBy) ?? null) : null,
    checkedAt: c.checkedAt ? c.checkedAt.toISOString() : null,
    rejectReason: c.rejectReason,
  });
  const dtos: BatchStageDto[] = stages.map((s) => ({
    id: s.id,
    stageNo: s.stageNo,
    name: s.name,
    instructions: routing.find((r) => r.id === s.formulaStageId)?.instructions ?? null,
    lineClearanceRequired: s.lineClearanceRequired,
    ipcRequired: s.ipcRequired,
    status: s.status,
    productionLineId: s.productionLineId,
    productionLineCode: s.productionLineId ? (lines.get(s.productionLineId)?.code ?? null) : null,
    machineHours: s.machineHours,
    labourHours: s.labourHours,
    ipcNotes: s.ipcNotes,
    ipcChecks: checks
      .filter((c) => c.formulaStageId === s.formulaStageId)
      .map((c) => ({ id: c.id, seq: c.seq, name: c.name, unit: c.unit, lowerLimit: c.lowerLimit, upperLimit: c.upperLimit })),
    ipcResults: results.filter((r) => r.batchStageId === s.id).map(ipcResultDto),
    ipcDeviationId: s.ipcDeviationId,
    ipcDeviationDocNo: s.ipcDeviationId ? (devNos.get(s.ipcDeviationId) ?? null) : null,
    signedBy: s.signedBy,
    signedByName: s.signedBy ? (users.get(s.signedBy) ?? null) : null,
    signedAt: s.signedAt ? s.signedAt.toISOString() : null,
    clearances: clearances.filter((c) => c.batchStageId === s.id).map(clearanceDto),
  }));
  return { stages: dtos, unverifiedIssues: await repo.unverifiedIssueCount(db, order.id), resourceHours: resourceHours(stages, lines) };
}

function ipcResultDto(r: repo.IpcResultRow): IpcResultDto {
  return { checkId: r.ipcCheckId, name: r.name, unit: r.unit, lowerLimit: r.lowerLimit, upperLimit: r.upperLimit, value: r.resultValue, withinLimits: r.withinLimits };
}

/** Resource hours of the signed stages, per production line. */
function resourceHours(stages: repo.BatchStageRow[], lines: Map<string, ProductionLineRef>): ResourceHoursDto[] {
  const byLine = new Map<string, { machine: Decimal; labour: Decimal }>();
  for (const s of stages) {
    if (s.status !== 'SIGNED' || !s.productionLineId) continue;
    const t = byLine.get(s.productionLineId) ?? { machine: new Decimal(0), labour: new Decimal(0) };
    byLine.set(s.productionLineId, { machine: t.machine.plus(s.machineHours ?? 0), labour: t.labour.plus(s.labourHours ?? 0) });
  }
  return [...byLine.entries()].map(([id, t]) => ({
    productionLineId: id,
    productionLineCode: lines.get(id)?.code ?? '',
    machineHours: t.machine.toFixed(4),
    labourHours: t.labour.toFixed(4),
  }));
}

/** Active production lines for the floor's line picker (prod.view). */
export async function floorProductionLines(auth: AuthContext): Promise<ProductionLineRef[]> {
  return activeProductionLines(db, auth.companyId);
}

// ---------------------------------------------------------------- line clearance

export async function recordClearance(
  auth: AuthContext,
  orderId: string,
  stageId: string,
  input: RecordLineClearanceRequest,
  meta: RequestMeta,
): Promise<BatchStagesDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who clears the line signs with the meaning PERFORMED');
  await withTransaction(txContext(auth), (tx) => checkClearable(tx, auth, orderId, stageId, input.productionLineId));
  const proof = await verifySignature(auth, input.signature, meta, clearanceSubject(stageId, input.productionLineId));
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const { order, stage } = await checkClearable(tx, auth, orderId, stageId, input.productionLineId);
    const sig = await recordSignature(tx, proof, { table: BATCH_STAGE_TABLE, id: stage.id }, ['PERFORMED']);
    const c = await repo.insertClearance(tx, {
      orderId: order.id,
      batchStageId: stage.id,
      productionLineId: input.productionLineId,
      notes: input.notes?.trim() || null,
      doerEsignId: sig.id,
      status: 'CLEARED',
    });
    await recordInitialStatus(tx, LineClearanceMoves, { entityId: c.id, to: 'CLEARED', actor: auth });
  });
  return listStages(auth, orderId);
}

/** IPQA checks a clearance: VERIFIED (meaning REVIEWED) or REJECTED (meaning REJECTED, with the signature's reason). */
export async function checkClearance(
  auth: AuthContext,
  orderId: string,
  clearanceId: string,
  outcome: 'VERIFIED' | 'REJECTED',
  input: CheckLineClearanceRequest,
  meta: RequestMeta,
): Promise<BatchStagesDto> {
  const meaning = outcome === 'VERIFIED' ? 'REVIEWED' : 'REJECTED';
  if (input.signature.meaning !== meaning) throw new AppError('VALIDATION_FAILED', `IPQA signs this with the meaning ${meaning}`);
  await withTransaction(txContext(auth), (tx) => lockClearanceToCheck(tx, auth, orderId, clearanceId));
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const c = await lockClearanceToCheck(tx, auth, orderId, clearanceId);
    const sig = await recordSignature(tx, proof, { table: LINE_CLEARANCE_TABLE, id: c.id }, [meaning]);
    await transition(tx, LineClearanceMoves, {
      entityId: c.id,
      to: outcome,
      actor: auth,
      signature: sig,
      alsoSet: {
        checked_by: auth.userId,
        checked_at: new Date().toISOString(),
        check_esign_id: sig.id,
        reject_reason: outcome === 'REJECTED' ? input.signature.reason : null,
      },
    });
  });
  return listStages(auth, orderId);
}

// ---------------------------------------------------------------- stage sign

export async function signStage(auth: AuthContext, orderId: string, stageId: string, input: SignStageRequest, meta: RequestMeta): Promise<BatchStagesDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who signs a stage signs with the meaning PERFORMED');
  await withTransaction(txContext(auth), (tx) => checkSignable(tx, auth, orderId, stageId, input));
  const subject = stageSubject(stageId, input.productionLineId, input.machineHours, input.labourHours, input.ipcResults, input.deviationId ?? null);
  const proof = await verifySignature(auth, input.signature, meta, subject);
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const { stage, ipc, deviation } = await checkSignable(tx, auth, orderId, stageId, input);
    const sig = await recordSignature(tx, proof, { table: BATCH_STAGE_TABLE, id: stage.id }, ['PERFORMED']);
    // The results are written while the stage is still PENDING (0092 guard); the DB re-checks them at commit.
    await repo.insertIpcResults(
      tx,
      ipc.map(({ check, value, within }) => ({
        orderId: stage.orderId,
        batchStageId: stage.id,
        ipcCheckId: check.id,
        name: check.name,
        unit: check.unit,
        lowerLimit: check.lowerLimit,
        upperLimit: check.upperLimit,
        resultValue: value,
        withinLimits: within,
      })),
    );
    await transition(tx, BatchStageMoves, {
      entityId: stage.id,
      to: 'SIGNED',
      actor: auth,
      signature: sig,
      alsoSet: {
        production_line_id: input.productionLineId,
        machine_hours: h4(input.machineHours),
        labour_hours: h4(input.labourHours),
        ipc_notes: input.ipcNotes?.trim() || null,
        ipc_deviation_id: deviation?.id ?? null,
        signed_by: auth.userId,
        signed_at: new Date().toISOString(),
        sign_esign_id: sig.id,
      },
    });
  });
  return listStages(auth, orderId);
}

// ---------------------------------------------------------------- internals

/** Locks the batch and its stages; returns the stage after the checks every stage action shares. */
async function lockStage(tx: Tx, auth: AuthContext, orderId: string, stageId: string) {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const stages = await repo.lockStages(tx, order.id);
  const stage = stages.find((s) => s.id === stageId);
  if (!stage) throw new AppError('NOT_FOUND', 'Batch stage not found');
  if (stage.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', `Stage ${stage.stageNo} (${stage.name}) is already signed`, { status: stage.status });
  const earlier = stages.find((s) => s.stageNo < stage.stageNo && s.status !== 'SIGNED');
  return { order, stage, earlier };
}

async function activeLine(tx: Tx, auth: AuthContext, lineId: string): Promise<ProductionLineRef> {
  const line = (await productionLineRefs(tx, auth.companyId, [lineId])).get(lineId);
  if (!line) throw new AppError('VALIDATION_FAILED', 'Production line not found', { field: 'productionLineId' });
  if (!line.isActive) throw new AppError('VALIDATION_FAILED', `Production line ${line.code} is not active`, { field: 'productionLineId' });
  return line;
}

async function checkClearable(tx: Tx, auth: AuthContext, orderId: string, stageId: string, lineId: string) {
  const { order, stage, earlier } = await lockStage(tx, auth, orderId, stageId);
  if (order.status !== 'RELEASED' && order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; lines are cleared for a RELEASED or IN_PROCESS batch`, { status: order.status });
  }
  if (!stage.lineClearanceRequired) throw new AppError('VALIDATION_FAILED', `Stage ${stage.stageNo} (${stage.name}) needs no line clearance`);
  if (earlier) throw new AppError('STAGE_OUT_OF_ORDER', `Sign stage ${earlier.stageNo} (${earlier.name}) before clearing the line for stage ${stage.stageNo}`, { signFirst: earlier.stageNo });
  const open = (await repo.clearancesOf(tx, order.id)).find((c) => c.batchStageId === stage.id && c.status !== 'REJECTED');
  if (open) {
    throw new AppError('ALREADY_EXISTS', `The line for stage ${stage.stageNo} is already cleared (${open.status}); a new clearance follows only a rejection`, { clearanceId: open.id });
  }
  await activeLine(tx, auth, lineId);
  return { order, stage };
}

async function lockClearanceToCheck(tx: Tx, auth: AuthContext, orderId: string, clearanceId: string): Promise<repo.LineClearanceRow> {
  const c = await repo.lockClearance(tx, auth.companyId, clearanceId);
  if (!c || c.orderId !== orderId) throw new AppError('NOT_FOUND', 'Line clearance not found');
  if (c.status !== 'CLEARED') throw new AppError('INVALID_TRANSITION', `This line clearance is already ${c.status}`, { status: c.status });
  if (c.createdBy === auth.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'You cleared this line; another person (IPQA) checks it', { doneBy: c.createdBy });
  const stage = (await repo.stagesOf(tx, orderId)).find((s) => s.id === c.batchStageId);
  if (stage?.status !== 'PENDING') throw new AppError('INVALID_TRANSITION', 'The stage is already signed');
  return c;
}

interface CheckedIpcResult {
  check: ProductionIpcCheckRef;
  value: string;
  within: boolean;
}

async function checkSignable(
  tx: Tx,
  auth: AuthContext,
  orderId: string,
  stageId: string,
  input: SignStageRequest,
): Promise<{ stage: repo.BatchStageRow; ipc: CheckedIpcResult[]; deviation: { id: string; docNo: string } | null }> {
  const { order, stage, earlier } = await lockStage(tx, auth, orderId, stageId);
  if (order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; stages are signed while it is IN_PROCESS`, { status: order.status });
  }
  if (earlier) throw new AppError('STAGE_OUT_OF_ORDER', `Sign stage ${earlier.stageNo} (${earlier.name}) first`, { signFirst: earlier.stageNo });
  // Owner 2026-12-01: nothing is signed while dispensing waits for its checker.
  const unverified = await repo.unverifiedIssueCount(tx, order.id);
  if (unverified > 0) {
    throw new AppError('DISPENSING_NOT_VERIFIED', `${unverified} material issue(s) of batch ${order.batchNo} wait for the dispensing checker; verify them first`, { unverified });
  }
  const line = await activeLine(tx, auth, input.productionLineId);
  if (stage.lineClearanceRequired) {
    const ok = (await repo.clearancesOf(tx, order.id)).some((c) => c.batchStageId === stage.id && c.status === 'VERIFIED' && c.productionLineId === line.id);
    if (!ok) {
      throw new AppError('LINE_CLEARANCE_NOT_VERIFIED', `Stage ${stage.stageNo} (${stage.name}) needs a line clearance of ${line.code} verified by IPQA`, { stageNo: stage.stageNo });
    }
  }
  if (stage.ipcRequired && !input.ipcNotes?.trim()) {
    throw new AppError('IPC_NOTES_REQUIRED', `Stage ${stage.stageNo} (${stage.name}) is signed with its IPC notes`, { field: 'ipcNotes' });
  }
  const ipc = await checkIpcResults(tx, auth, stage, input.ipcResults);
  const outside = ipc.filter((r) => !r.within);
  let deviation: { id: string; docNo: string } | null = null;
  if (outside.length > 0) {
    if (!input.deviationId) {
      throw new AppError(
        'DEVIATION_REQUIRED',
        `${outside.length} IPC result(s) of stage ${stage.stageNo} (${stage.name}) are outside their limits; name an OPEN deviation of batch ${order.batchNo}`,
        { outOfLimits: outside.map((r) => r.check.name) },
      );
    }
    deviation = await assertOpenDeviationOfBatch(tx, auth.companyId, order.id, input.deviationId);
  } else if (input.deviationId) {
    throw new AppError('VALIDATION_FAILED', 'A deviation is named only when an IPC result is outside its limits', { field: 'deviationId' });
  }
  return { stage, ipc, deviation };
}

/** One result per IPC check of the stage, each flagged against its limits. */
async function checkIpcResults(tx: Tx, auth: AuthContext, stage: repo.BatchStageRow, given: SignStageRequest['ipcResults']): Promise<CheckedIpcResult[]> {
  const checks = await formulaStageIpcCheckRefs(tx, auth.companyId, [stage.formulaStageId]);
  const seen = new Set<string>();
  for (const r of given) {
    if (!checks.some((c) => c.id === r.checkId)) throw new AppError('VALIDATION_FAILED', `IPC check ${r.checkId} is not a check of stage ${stage.stageNo}`, { field: 'ipcResults' });
    if (seen.has(r.checkId)) throw new AppError('VALIDATION_FAILED', `IPC check ${r.checkId} has two results`, { field: 'ipcResults' });
    seen.add(r.checkId);
  }
  const missing = checks.filter((c) => !seen.has(c.id));
  if (missing.length > 0) {
    throw new AppError('IPC_RESULTS_INCOMPLETE', `Stage ${stage.stageNo} (${stage.name}) is signed with a result for every IPC check: ${missing.map((c) => c.name).join(', ')}`, {
      missing: missing.map((c) => c.name),
    });
  }
  return checks.map((check) => {
    const value = h4(given.find((r) => r.checkId === check.id)?.value ?? '0');
    return { check, value, within: withinLimits(value, check.lowerLimit, check.upperLimit) };
  });
}
