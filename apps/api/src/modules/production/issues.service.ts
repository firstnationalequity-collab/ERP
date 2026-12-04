// Material issue by scan with a dispensing checker; returns from the floor (build-plan M6 task 3; architecture §4
// RELEASED → IN_PROCESS, §6 posting rules; rule 2; owner Q18 checker steps; 0055).
//   Issue (Storekeeper, inv.movement.post, e-signature PERFORMED): the scanned lot must be in the batch's lot plan
//   (LOT_NOT_IN_PLAN), taken in FEFO order within its material line (FEFO_VIOLATION while an earlier-expiring planned
//   lot still has quantity to issue), and no more than its plan still holds (ISSUE_EXCEEDS_PLAN). One transaction:
//   ISSUE movement consuming the batch's reservation + MATERIAL_ISSUE journal (Dr WIP of the batch / Cr inventory) +
//   the issue row ISSUED; the first issue moves the batch RELEASED → IN_PROCESS (system).
//   Verify (a different user holding prod.stage.sign, e-signature REVIEWED): ISSUED → VERIFIED; the doer never
//   verifies (SEGREGATION_OF_DUTIES, service and DB).
//   Return (Storekeeper, IN_PROCESS batch, reason): ISSUE_RETURN movement + MATERIAL_RETURN journal (Dr inventory /
//   Cr WIP), up to what is still issued from that lot; no checker (agent default, verification list).
// The DB keeps the lot plan's issued quantity from these rows (0055).
import { Decimal } from 'decimal.js';
import type { BatchOpenDeviationDto, ExtraIssueRequest, IssueMaterialRequest, MaterialIssueDto, MaterialIssueStatus, ReturnMaterialRequest, VerifyIssueRequest } from '@albert/shared';
import { MaterialIssueStatus as IssueStatuses } from '@albert/shared';
import { db, withTransaction, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, signatureManifestations, verifySignature, verifyWitness } from '../../core/esign/esign.service';
import { permissionKeysForUser } from '../../core/auth/auth.repo';
import { defineTransitions, recordInitialStatus, systemActor, transition } from '../../core/transition/transition';
import { userNames } from '../../core/access/access.service';
import { lotIdsOfItems, lotStock, lotsByIds, postMovement, type Lot } from '../../engines/inventory';
import { postStockJournal } from '../../engines/posting';
import { productionItemNames } from '../masters/production-refs.service';
import { lineLotsForExtraIssue, PROD_ORDER_DOC, PRODUCTION_ORDER_TABLE, ProductionOrderMoves } from './orders.service';
import { extraIssueDeviationPct } from './production.settings';
import { assertOpenDeviationOfBatch, openDeviationsOfBatch } from '../qa/deviations.service';
import { lotPotency } from './potency';
import * as repo from './production.repo';

export const MATERIAL_ISSUE_TABLE = 'prod.material_issues';

export const MaterialIssueMoves = defineTransitions<MaterialIssueStatus>({
  entityTable: MATERIAL_ISSUE_TABLE,
  statuses: IssueStatuses,
  moves: [
    { from: null, to: 'ISSUED', permission: 'inv.movement.post' },
    { from: null, to: 'RETURNED', permission: 'inv.movement.post', reasonRequired: true },
    { from: 'ISSUED', to: 'VERIFIED', permission: 'prod.stage.sign', esign: ['REVIEWED'] },
  ],
});

/** What the doer signs for: the batch, the scanned lot and the quantity. */
export const issueSubject = (orderId: string, barcode: string, qty: string) => `MATERIAL_ISSUE:${orderId}:${barcode.trim().toUpperCase()}:${new Decimal(qty).toFixed(4)}`;

const remaining = (r: repo.ProductionOrderLotRow) => new Decimal(r.plannedQty).minus(r.issuedQty);

// ---------------------------------------------------------------- reads

export async function listIssues(auth: AuthContext, orderId: string): Promise<MaterialIssueDto[]> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  return toDtos(auth.companyId, await repo.issuesOf(db, order.id));
}

// ---------------------------------------------------------------- writes

export async function issueMaterial(auth: AuthContext, orderId: string, input: IssueMaterialRequest, meta: RequestMeta): Promise<MaterialIssueDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who dispenses signs with the meaning PERFORMED');
  // Refuse before asking for the password, then again under lock.
  await withTransaction(txContext(auth), (tx) => pickPlanRow(tx, auth, orderId, input));
  const proof = await verifySignature(auth, input.signature, meta, issueSubject(orderId, input.barcode, input.qty));
  const id = await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const { order, row, lot } = await pickPlanRow(tx, auth, orderId, input);
    const locationId = await sourceLocation(tx, auth, lot, input.qty, input.locationId);
    const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
    const movement = await postMovement(tx, auth, {
      type: 'ISSUE',
      lotId: lot.id,
      locationId,
      qty: input.qty,
      date: companyToday(),
      ...doc,
      consumeReservation: doc,
    });
    await postStockJournal(tx, auth, {
      movements: [movement],
      narration: `Issue of lot ${lot.lotNo} to batch ${order.batchNo}`,
      dimensions: { productionOrderId: order.id },
    });
    const sig = await recordSignature(tx, proof, { table: PRODUCTION_ORDER_TABLE, id: order.id }, ['PERFORMED']);
    const issue = await repo.insertIssue(tx, {
      orderId: order.id,
      orderLotId: row.id,
      kind: 'ISSUE',
      qty: new Decimal(input.qty).toFixed(4),
      locationId,
      movementId: movement.id,
      doerEsignId: sig.id,
      reason: null,
      status: 'ISSUED',
    });
    await recordInitialStatus(tx, MaterialIssueMoves, { entityId: issue.id, to: 'ISSUED', actor: auth });
    if (order.status === 'RELEASED') {
      await transition(tx, ProductionOrderMoves, { entityId: order.id, to: 'IN_PROCESS', actor: systemActor(auth.companyId) });
    }
    return issue.id;
  });
  return getIssue(auth, orderId, id);
}

/** What the Storekeeper and the authorising Production Manager sign for: batch, line, lot and quantity. */
export const extraIssueSubject = (orderId: string, materialId: string, barcode: string, qty: string) =>
  `EXTRA_ISSUE:${orderId}:${materialId}:${barcode.trim().toUpperCase()}:${new Decimal(qty).toFixed(4)}`;

/**
 * Extra issue (core enhancement 2, owner 03-12-2026; 0075): more of a material line than its lot plan holds, once the
 * line's planned lots are fully issued (PLAN_NOT_EXHAUSTED). The Storekeeper signs PERFORMED; the Production Manager
 * (prod.extra_issue.approve, a different person) authorises at the same terminal, APPROVED, with the reason. Only the
 * plan limit is bypassed: the lot must be an APPROVED, unexpired lot of the line's item and owner with free stock, the
 * earliest-expiring one (FEFO_VIOLATION); the movement re-checks status and expiry at use. One transaction: an extra
 * lot-plan row, the ISSUE movement + MATERIAL_ISSUE journal, the issue row ISSUED (the dispensing checker verifies it
 * as any issue). The database re-checks the signature, the key and that the extra row is issued in full.
 * Above prod.extra_issue.deviation_pct of the line's plan it names an OPEN deviation of the batch (owner 2026-12-03; 0077).
 */
export async function extraIssue(auth: AuthContext, orderId: string, input: ExtraIssueRequest, meta: RequestMeta): Promise<MaterialIssueDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who dispenses signs with the meaning PERFORMED');
  if (input.authorization.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'The Production Manager authorises with the meaning APPROVED');
  await withTransaction(txContext(auth), (tx) => pickExtraLot(tx, auth, orderId, input));
  const subject = extraIssueSubject(orderId, input.materialId, input.barcode, input.qty);
  const proof = await verifySignature(auth, input.signature, meta, subject);
  const authorizer = await verifyWitness(auth, input.authorization, meta, subject);
  const id = await withTransaction(txContext(auth, `Extra issue: ${input.reason}`), async (tx) => {
    const { order, material, lot, candidate, deviation } = await pickExtraLot(tx, auth, orderId, input);
    if (!(await permissionKeysForUser(tx, authorizer.userId)).includes('prod.extra_issue.approve')) {
      throw new AppError('FORBIDDEN', `${authorizer.fullName} does not hold prod.extra_issue.approve; the Production Manager authorises an extra issue`);
    }
    const qty = new Decimal(input.qty).toFixed(4);
    let potencyPct: string | null = null;
    if (material.isApi) {
      const potency = lotPotency(material.assayBasis ?? 'AS_IS', lot.assayPct, lot.waterPct);
      if (!potency) throw new AppError('VALIDATION_FAILED', `Lot ${lot.lotNo} has no assay (and water) result for this API line`);
      potencyPct = potency.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
    }
    const authorization = await recordSignature(tx, authorizer, { table: PRODUCTION_ORDER_TABLE, id: order.id }, ['APPROVED']);
    const planRow = await repo.insertExtraLotPlan(tx, {
      orderId: order.id,
      materialId: material.id,
      lotId: lot.id,
      plannedQty: qty,
      potencyPct,
      plannedAssayPct: material.isApi ? lot.assayPct : null,
      plannedWaterPct: material.isApi ? lot.waterPct : null,
      isExtra: true,
      extraReason: input.reason,
      extraEsignId: authorization.id,
      extraDeviationId: deviation?.id ?? null,
    });
    const locationId = input.locationId ?? (await sourceLocation(tx, auth, lot, qty, candidate.locations.length === 1 ? candidate.locations[0]!.locationId : undefined));
    const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
    const movement = await postMovement(tx, auth, { type: 'ISSUE', lotId: lot.id, locationId, qty, date: companyToday(), ...doc });
    await postStockJournal(tx, auth, {
      movements: [movement],
      narration: `Extra issue of lot ${lot.lotNo} to batch ${order.batchNo}: ${input.reason}`.slice(0, 500),
      dimensions: { productionOrderId: order.id },
    });
    const sig = await recordSignature(tx, proof, { table: PRODUCTION_ORDER_TABLE, id: order.id }, ['PERFORMED']);
    const issue = await repo.insertIssue(tx, {
      orderId: order.id,
      orderLotId: planRow.id,
      kind: 'ISSUE',
      qty,
      locationId,
      movementId: movement.id,
      doerEsignId: sig.id,
      reason: null,
      status: 'ISSUED',
    });
    await recordInitialStatus(tx, MaterialIssueMoves, { entityId: issue.id, to: 'ISSUED', actor: auth });
    if (order.status === 'RELEASED') {
      await transition(tx, ProductionOrderMoves, { entityId: order.id, to: 'IN_PROCESS', actor: systemActor(auth.companyId) });
    }
    return issue.id;
  });
  return getIssue(auth, orderId, id);
}

/** The lot an extra issue takes, with every refusal (batch status, line, plan left, lot usable, FEFO, quantity). */
async function pickExtraLot(tx: Tx, auth: AuthContext, orderId: string, input: ExtraIssueRequest) {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  if (order.status !== 'RELEASED' && order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; material is issued to a RELEASED or IN_PROCESS batch`, { status: order.status });
  }
  const material = (await repo.materialsOf(tx, [order.id])).find((m) => m.id === input.materialId);
  if (!material) throw new AppError('VALIDATION_FAILED', `Material line ${input.materialId} is not batch ${order.batchNo}'s`, { field: 'materialId' });
  const plan = await repo.lockLotPlan(tx, order.id);
  const open = plan.filter((r) => r.materialId === material.id && !r.isExtra && remaining(r).gt(0));
  if (open.length) {
    const lots = await lotsByIds(tx, auth.companyId, open.map((r) => r.lotId));
    throw new AppError('PLAN_NOT_EXHAUSTED', `Line ${material.lineNo} still has planned material to issue (lot ${lots.get(open[0]!.lotId)?.lotNo ?? open[0]!.lotId}: ${remaining(open[0]!).toFixed(4)}); issue it first`, {
      left: open.map((r) => ({ lotId: r.lotId, qty: remaining(r).toFixed(4) })),
    });
  }
  const barcode = input.barcode.trim().toUpperCase();
  const candidates = await lineLotsForExtraIssue(tx, auth.companyId, order, material, companyToday());
  const candidate = candidates.find((c) => c.lotNo.toUpperCase() === barcode);
  if (!candidate) {
    const ofItem = await lotsByIds(tx, auth.companyId, await lotIdsOfItems(tx, auth.companyId, [material.itemId]));
    const lot = [...ofItem.values()].find((l) => l.lotNo.toUpperCase() === barcode);
    if (!lot) throw new AppError('VALIDATION_FAILED', `Lot ${input.barcode} is not a lot of line ${material.lineNo}'s material`, { barcode: input.barcode });
    if (lot.status !== 'APPROVED') throw new AppError('LOT_NOT_APPROVED', `Lot ${lot.lotNo} is ${lot.status}; only APPROVED lots are issued`, { lotId: lot.id, status: lot.status });
    throw new AppError('INSUFFICIENT_STOCK', `Lot ${lot.lotNo} cannot be issued to this line: expired, retest due, another owner's, or no free stock`, { lotId: lot.id });
  }
  const before = (a: string | null, b: string | null) => a !== null && (b === null || a < b);
  const earlier = candidates.find((c) => c.lotId !== candidate.lotId && before(c.expiryDate, candidate.expiryDate));
  if (earlier) throw new AppError('FEFO_VIOLATION', `Issue lot ${earlier.lotNo} first (it expires earlier)`, { issueFirst: earlier.lotNo });
  if (new Decimal(input.qty).gt(candidate.available)) {
    throw new AppError('INSUFFICIENT_STOCK', `Lot ${candidate.lotNo} has ${candidate.available} free; ${new Decimal(input.qty).toFixed(4)} requested`, {
      available: candidate.available,
      requested: new Decimal(input.qty).toFixed(4),
    });
  }
  const lot = (await lotsByIds(tx, auth.companyId, [candidate.lotId])).get(candidate.lotId)!;
  // Owner 2026-12-03 (0077): above prod.extra_issue.deviation_pct of the line's planned quantity, counting every extra
  // issue of the line and this one, the extra issue names an OPEN deviation of the batch.
  const ofLine = plan.filter((r) => r.materialId === material.id);
  const planned = ofLine.filter((r) => !r.isExtra).reduce((s, r) => s.plus(r.plannedQty), new Decimal(0));
  const extra = ofLine.filter((r) => r.isExtra).reduce((s, r) => s.plus(r.plannedQty), new Decimal(0)).plus(input.qty);
  const pct = new Decimal(await extraIssueDeviationPct(tx, auth.companyId));
  const limit = planned.times(pct).div(100);
  if (extra.gt(limit) && !input.deviationId) {
    throw new AppError(
      'DEVIATION_REQUIRED',
      `Extra issues of line ${material.lineNo} would reach ${extra.toFixed(4)}, more than ${pct.toFixed()}% of its planned ${planned.toFixed(4)}; name an OPEN deviation of batch ${order.batchNo}`,
      { extraQty: extra.toFixed(4), plannedQty: planned.toFixed(4), limitQty: limit.toFixed(4), pct: pct.toFixed() },
    );
  }
  const deviation = input.deviationId ? await assertOpenDeviationOfBatch(tx, auth.companyId, order.id, input.deviationId) : null;
  return { order, material, lot, candidate, deviation };
}

/** The batch's OPEN deviations, for an extra issue that needs one (0077). */
export async function openDeviationsForExtraIssue(auth: AuthContext, orderId: string): Promise<BatchOpenDeviationDto[]> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  return openDeviationsOfBatch(db, auth.companyId, order.id);
}

/** The dispensing checker: a different user verifies the weighing with an e-signature (REVIEWED). */
export async function verifyIssue(auth: AuthContext, orderId: string, issueId: string, input: VerifyIssueRequest, meta: RequestMeta): Promise<MaterialIssueDto> {
  if (input.signature.meaning !== 'REVIEWED') throw new AppError('VALIDATION_FAILED', 'The checker signs with the meaning REVIEWED');
  await withTransaction(txContext(auth), (tx) => lockIssueToVerify(tx, auth, orderId, issueId));
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const issue = await lockIssueToVerify(tx, auth, orderId, issueId);
    const sig = await recordSignature(tx, proof, { table: MATERIAL_ISSUE_TABLE, id: issue.id }, ['REVIEWED']);
    await repo.setIssueVerified(tx, issue.id, auth.userId, sig.id);
    await transition(tx, MaterialIssueMoves, { entityId: issue.id, to: 'VERIFIED', actor: auth, signature: sig });
  });
  return getIssue(auth, orderId, issueId);
}

/** Unused material of an issued lot back to a store location (IN_PROCESS batch, reason). */
export async function returnMaterial(auth: AuthContext, orderId: string, input: ReturnMaterialRequest): Promise<MaterialIssueDto> {
  const id = await withTransaction(txContext(auth, input.reason), async (tx) => {
    const order = await repo.lockOrder(tx, auth.companyId, orderId);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    if (order.status !== 'IN_PROCESS') {
      throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; material is returned from an IN_PROCESS batch`, { status: order.status });
    }
    const rows = await repo.lockLotPlan(tx, order.id);
    const lots = await lotsByIds(tx, auth.companyId, rows.map((r) => r.lotId));
    const scanned = rows.filter((r) => sameLot(lots.get(r.lotId), input.barcode));
    if (scanned.length === 0) throw new AppError('LOT_NOT_IN_PLAN', `Lot ${input.barcode} is not in batch ${order.batchNo}'s lot plan`, { barcode: input.barcode });
    // The latest plan row of that lot that still has material issued.
    const row = [...scanned].reverse().find((r) => new Decimal(r.issuedQty).gt(0));
    const qty = new Decimal(input.qty);
    if (!row || qty.gt(row.issuedQty)) {
      throw new AppError('ISSUE_EXCEEDS_PLAN', `Only ${row ? new Decimal(row.issuedQty).toFixed(4) : '0.0000'} of lot ${input.barcode} is issued to the batch`, {
        issued: row?.issuedQty ?? '0.0000',
        requested: qty.toFixed(4),
      });
    }
    const lot = lots.get(row.lotId)!;
    const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
    const movement = await postMovement(tx, auth, { type: 'ISSUE_RETURN', lotId: lot.id, locationId: input.locationId, qty: qty.toFixed(4), date: companyToday(), ...doc });
    await postStockJournal(tx, auth, {
      movements: [movement],
      narration: `Return of lot ${lot.lotNo} from batch ${order.batchNo}: ${input.reason}`,
      dimensions: { productionOrderId: order.id },
    });
    const issue = await repo.insertIssue(tx, {
      orderId: order.id,
      orderLotId: row.id,
      kind: 'RETURN',
      qty: qty.toFixed(4),
      locationId: input.locationId,
      movementId: movement.id,
      doerEsignId: null,
      reason: input.reason,
      status: 'RETURNED',
    });
    await recordInitialStatus(tx, MaterialIssueMoves, { entityId: issue.id, to: 'RETURNED', actor: auth, reason: input.reason });
    return issue.id;
  });
  return getIssue(auth, orderId, id);
}

// ---------------------------------------------------------------- internals

const sameLot = (lot: Lot | undefined, barcode: string) => lot !== undefined && lot.lotNo.toUpperCase() === barcode.trim().toUpperCase();

/** The lot plan row the scan issues from, with every refusal (status, plan, FEFO, quantity). Locks order and plan. */
async function pickPlanRow(tx: Tx, auth: AuthContext, orderId: string, input: IssueMaterialRequest) {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  if (order.status !== 'RELEASED' && order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; material is issued to a RELEASED or IN_PROCESS batch`, { status: order.status });
  }
  const rows = await repo.lockLotPlan(tx, order.id);
  const lots = await lotsByIds(tx, auth.companyId, rows.map((r) => r.lotId));
  const scanned = rows.filter((r) => sameLot(lots.get(r.lotId), input.barcode));
  if (scanned.length === 0) {
    throw new AppError('LOT_NOT_IN_PLAN', `Lot ${input.barcode} is not in batch ${order.batchNo}'s lot plan; scan a planned lot`, { barcode: input.barcode });
  }
  const row = scanned.find((r) => remaining(r).gt(0));
  const qty = new Decimal(input.qty);
  if (!row || qty.gt(remaining(row))) {
    throw new AppError('ISSUE_EXCEEDS_PLAN', `Lot ${input.barcode} has ${row ? remaining(row).toFixed(4) : '0.0000'} left to issue to this batch`, {
      left: row ? remaining(row).toFixed(4) : '0.0000',
      requested: qty.toFixed(4),
    });
  }
  // FEFO: the lot plan of a line is in FEFO order; an earlier lot of the same line is issued first.
  const earlier = rows.find((r) => r.materialId === row.materialId && BigInt(r.id) < BigInt(row.id) && remaining(r).gt(0));
  if (earlier) {
    const lotNo = lots.get(earlier.lotId)?.lotNo ?? earlier.lotId;
    throw new AppError('FEFO_VIOLATION', `Issue lot ${lotNo} first (it expires earlier; ${remaining(earlier).toFixed(4)} left to issue)`, { issueFirst: lotNo });
  }
  return { order, row, lot: lots.get(row.lotId)! };
}

/** Where the lot is taken from: the given location, or its only location with stock. */
async function sourceLocation(tx: Tx, auth: AuthContext, lot: Lot, qty: string, locationId: string | undefined): Promise<string> {
  if (locationId) return locationId;
  const stock = (await lotStock(tx, auth.companyId, lot.id)).filter((s) => new Decimal(s.qty).gt(0));
  if (stock.length === 1) return stock[0]!.locationId;
  if (stock.length === 0) throw new AppError('INSUFFICIENT_STOCK', `Lot ${lot.lotNo} has no stock`, { lotId: lot.id, requested: qty });
  throw new AppError('VALIDATION_FAILED', `Lot ${lot.lotNo} is at ${stock.length} locations; choose the one you take it from`, {
    locations: stock.map((s) => s.locationId),
  });
}

async function lockIssueToVerify(tx: Tx, auth: AuthContext, orderId: string, issueId: string): Promise<repo.MaterialIssueRow> {
  const issue = await repo.lockIssue(tx, auth.companyId, issueId);
  if (!issue || issue.orderId !== orderId) throw new AppError('NOT_FOUND', 'Material issue not found');
  if (issue.status !== 'ISSUED') {
    throw new AppError('INVALID_TRANSITION', `This ${issue.kind === 'ISSUE' ? 'issue is already verified' : 'return needs no verification'}`, { status: issue.status });
  }
  if (issue.createdBy === auth.userId) {
    throw new AppError('SEGREGATION_OF_DUTIES', 'You dispensed this material; another person verifies it', { doneBy: issue.createdBy });
  }
  return issue;
}

async function getIssue(auth: AuthContext, orderId: string, issueId: string): Promise<MaterialIssueDto> {
  const dto = (await listIssues(auth, orderId)).find((i) => i.id === issueId);
  if (!dto) throw new AppError('NOT_FOUND', 'Material issue not found');
  return dto;
}

async function toDtos(companyId: string, rows: repo.MaterialIssueRow[]): Promise<MaterialIssueDto[]> {
  if (rows.length === 0) return [];
  const plan = await repo.lotPlanOf(db, rows[0]!.orderId);
  const materials = await repo.materialsOf(db, [rows[0]!.orderId]);
  const lots = await lotsByIds(db, companyId, plan.map((p) => p.lotId));
  const names = await productionItemNames(db, companyId, materials.map((m) => m.itemId));
  const users = await userNames(db, rows.flatMap((r) => [r.createdBy, ...(r.verifiedBy ? [r.verifiedBy] : [])]));
  const authorized = await signatureManifestations(db, companyId, plan.map((p) => p.extraEsignId));
  return rows.map((r) => {
    const p = plan.find((x) => x.id === r.orderLotId);
    const m = materials.find((x) => x.id === p?.materialId);
    const n = m ? names.get(m.itemId) : undefined;
    const lot = p ? lots.get(p.lotId) : undefined;
    return {
      id: r.id,
      kind: r.kind,
      status: r.status,
      materialLineNo: m?.lineNo ?? 0,
      itemCode: n?.code ?? '',
      itemName: n?.name ?? '',
      lotId: p?.lotId ?? '',
      lotNo: lot?.lotNo ?? '',
      qty: r.qty,
      uomCode: n?.uomCode ?? '',
      locationId: r.locationId,
      reason: r.reason ?? (p?.isExtra ? p.extraReason : null),
      extra: p?.isExtra ?? false,
      authorizedByName: p?.extraEsignId ? (authorized.get(p.extraEsignId)?.name ?? null) : null,
      doneBy: r.createdBy,
      doneByName: users.get(r.createdBy) ?? null,
      doneAt: r.createdAt.toISOString(),
      movementId: r.movementId,
      verifiedBy: r.verifiedBy,
      verifiedByName: r.verifiedBy ? (users.get(r.verifiedBy) ?? null) : null,
      verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
    };
  });
}
