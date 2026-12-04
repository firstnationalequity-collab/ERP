// Output / yield with a doer and a checker (build-plan M6 task 5; architecture §4 "(new) → QUARANTINE", §6 FG output,
// §7.7; owner 2026-11-18 Option A and Q8; owner 2026-12-01 DISPENSING_NOT_VERIFIED; 0057).
//   Record (doer, prod.stage.sign, e-signature PERFORMED): IN_PROCESS batch, every stage signed (STAGE_OUT_OF_ORDER),
//   no issue waiting for its dispensing checker (DISPENSING_NOT_VERIFIED), no open entry. Quantity in the FG item's
//   base unit; yield = quantity ÷ theoretical output (batch size in that unit) × 100, 4 decimals, judged against the
//   formula's range; mfg date from the first issue to today; expiry = last day of (mfg month + the FG item's shelf life months − 1), owner 2026-12-01, 0058
//   (SHELF_LIFE_REQUIRED). SIGNED; nothing is created.
//   Verify (checker, prod.output.verify, a different user — SEGREGATION_OF_DUTIES — e-signature REVIEWED): one
//   transaction creates the FG lot (lot no = batch no, QUARANTINE; a toll batch's lot is the customer's, zero value)
//   at the provisional value of the materials issued so far, posts OUTPUT + FG_OUTPUT (Dr FG inventory / Cr WIP),
//   opens the QC sample request and marks the entry VERIFIED.
//   Reject (checker, meaning REJECTED, the signature's reason): REJECTED; the doer records it again.
// The DB re-checks each rule (0057).
import { Decimal } from 'decimal.js';
import {
  ProductionOutputStatus,
  type CheckOutputRequest,
  type ProductionOutputDto,
  type ProductionOutputsDto,
  type RecordOutputRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { userNames } from '../../core/access/access.service';
import { createLot, fgUnitCost, lotsByIds, money, movementsOfDocument, postMovement } from '../../engines/inventory';
import { postStockJournal } from '../../engines/posting';
import { unitFactor } from '../masters/costing-refs.service';
import { productionFormula, productionItemNames, productionOutputItem, productionProduct } from '../masters/production-refs.service';
import { assertStockLocation } from '../masters/stock-refs.service';
import { requestSample } from '../qc/sample-requests.service';
import { PROD_ORDER_DOC, PRODUCTION_ORDER_TABLE } from './orders.service';
import { assertPackagingReconciled } from './packaging.service';
import * as repo from './production.repo';

export const PRODUCTION_OUTPUT_TABLE = 'prod.production_outputs';

export const ProductionOutputMoves = defineTransitions<ProductionOutputStatus>({
  entityTable: PRODUCTION_OUTPUT_TABLE,
  statuses: ProductionOutputStatus,
  moves: [
    { from: null, to: 'SIGNED', permission: 'prod.stage.sign' },
    { from: 'SIGNED', to: 'VERIFIED', permission: 'prod.output.verify', esign: ['REVIEWED'] },
    { from: 'SIGNED', to: 'REJECTED', permission: 'prod.output.verify', esign: ['REJECTED'], reasonRequired: true },
  ],
});

const q4 = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
/** What the doer signs for: the batch, the quantity, where it goes and the manufacturing date. */
export const outputSubject = (orderId: string, qty: string, locationId: string, mfgDate: string) =>
  `PRODUCTION_OUTPUT:${orderId}:${q4(qty).toFixed(4)}:${locationId}:${mfgDate}`;

/**
 * FG expiry (owner — confirmed 2026-12-01; 0058 master.fg_expiry_date): the last day of the month
 * (mfg month + shelf life months − 1). Mfg 12-2026, 24 months → 30-11-2028.
 */
export function fgExpiryDate(mfgDate: string, months: number): string {
  const [y, m] = mfgDate.split('-').map(Number) as [number, number];
  // Day 0 of the month after the last month = the last day of the last month (mfg month + months − 1).
  return new Date(Date.UTC(y, m - 1 + months, 0)).toISOString().slice(0, 10);
}

/** Yield % = quantity ÷ theoretical × 100, half-up to 4 decimals (the DB checks the same formula). */
export function yieldPct(qty: string, theoretical: string): string {
  return q4(new Decimal(qty).div(theoretical).times(100)).toFixed(4);
}

// ---------------------------------------------------------------- reads

export async function listOutputs(auth: AuthContext, orderId: string): Promise<ProductionOutputsDto> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const formula = await productionFormula(db, auth.companyId, order.formulaId);
  const theoretical = await theoreticalOutput(db, auth.companyId, order).catch(() => null);
  return {
    outputs: await toDtos(auth.companyId, await repo.outputsOf(db, order.id)),
    blockers: await blockers(db, order),
    theoreticalQty: theoretical?.qty ?? null,
    yieldMinPct: formula?.yieldMinPct ?? null,
    yieldMaxPct: formula?.yieldMaxPct ?? null,
  };
}

// ---------------------------------------------------------------- writes

export async function recordOutput(auth: AuthContext, orderId: string, input: RecordOutputRequest, meta: RequestMeta): Promise<ProductionOutputsDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who records the output signs with the meaning PERFORMED');
  const mfgDate = input.mfgDate ?? companyToday();
  // Refuse before asking for the password, then again under lock.
  await withTransaction(txContext(auth), (tx) => prepareOutput(tx, auth, orderId, input, mfgDate));
  const proof = await verifySignature(auth, input.signature, meta, outputSubject(orderId, input.qty, input.locationId, mfgDate));
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const v = await prepareOutput(tx, auth, orderId, input, mfgDate);
    const sig = await recordSignature(tx, proof, { table: PRODUCTION_ORDER_TABLE, id: orderId }, ['PERFORMED']);
    const row = await repo.insertOutput(tx, { ...v, doerEsignId: sig.id, status: 'SIGNED' });
    await recordInitialStatus(tx, ProductionOutputMoves, { entityId: row.id, to: 'SIGNED', actor: auth });
  });
  return listOutputs(auth, orderId);
}

/** The checker verifies (FG lot + FG_OUTPUT) or rejects a signed output entry. */
export async function checkOutput(
  auth: AuthContext,
  orderId: string,
  outputId: string,
  outcome: 'VERIFIED' | 'REJECTED',
  input: CheckOutputRequest,
  meta: RequestMeta,
): Promise<ProductionOutputsDto> {
  const meaning = outcome === 'VERIFIED' ? 'REVIEWED' : 'REJECTED';
  if (input.signature.meaning !== meaning) throw new AppError('VALIDATION_FAILED', `The checker signs this with the meaning ${meaning}`);
  await withTransaction(txContext(auth), (tx) => lockOutputToCheck(tx, auth, orderId, outputId, outcome));
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const { order, out } = await lockOutputToCheck(tx, auth, orderId, outputId, outcome);
    const sig = await recordSignature(tx, proof, { table: PRODUCTION_OUTPUT_TABLE, id: out.id }, [meaning]);
    const check = { checked_by: auth.userId, checked_at: new Date().toISOString(), check_esign_id: sig.id };
    if (outcome === 'REJECTED') {
      await transition(tx, ProductionOutputMoves, { entityId: out.id, to: 'REJECTED', actor: auth, signature: sig, alsoSet: { ...check, reject_reason: input.signature.reason } });
      return;
    }
    const { lotId, movementId } = await bookOutput(tx, auth, order, out);
    await transition(tx, ProductionOutputMoves, { entityId: out.id, to: 'VERIFIED', actor: auth, signature: sig, alsoSet: { ...check, lot_id: lotId, movement_id: movementId } });
  });
  return listOutputs(auth, orderId);
}

// ---------------------------------------------------------------- internals

/** Batch size in the FG item's base unit (the 100 % yield). */
async function theoreticalOutput(q: Queryable, companyId: string, order: repo.ProductionOrderRow) {
  const product = await productionProduct(q, companyId, order.productId);
  if (!product) throw new AppError('NOT_FOUND', 'Product not found');
  const item = await productionOutputItem(q, companyId, product.itemId);
  if (!item) throw new AppError('NOT_FOUND', 'FG item not found');
  const factor = await unitFactor(q, companyId, item.id, order.batchUomId, item.baseUomId);
  if (factor === null) {
    throw new AppError('UNIT_NOT_CONVERTIBLE', `The batch unit has no conversion to ${item.code}'s base unit; the yield cannot be computed`, { itemId: item.id });
  }
  return { item, qty: q4(new Decimal(order.batchSize).times(factor)).toFixed(4) };
}

/** Why output cannot be recorded now (for the screen); the service refuses with the same reasons. */
async function blockers(q: Queryable, order: repo.ProductionOrderRow): Promise<string[]> {
  const out: string[] = [];
  if (order.status !== 'IN_PROCESS') out.push(`Batch is ${order.status}; output is recorded while it is IN_PROCESS`);
  const pending = (await repo.stagesOf(q, order.id)).find((s) => s.status !== 'SIGNED');
  if (pending) out.push(`Stage ${pending.stageNo} (${pending.name}) is not signed`);
  const unverified = await repo.unverifiedIssueCount(q, order.id);
  if (unverified > 0) out.push(`${unverified} material issue(s) wait for the dispensing checker`);
  const open = (await repo.outputsOf(q, order.id)).find((o) => o.status !== 'REJECTED');
  if (open) out.push(`Output is already recorded (${open.status})`);
  return out;
}

/** Locks the batch and checks every rule of a new output entry; returns its values. */
async function prepareOutput(tx: Tx, auth: AuthContext, orderId: string, input: RecordOutputRequest, mfgDate: string) {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  if (order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; output is recorded while it is IN_PROCESS`, { status: order.status });
  }
  const pending = (await repo.lockStages(tx, order.id)).find((s) => s.status !== 'SIGNED');
  if (pending) {
    throw new AppError('STAGE_OUT_OF_ORDER', `Sign stage ${pending.stageNo} (${pending.name}) before recording the output`, { signFirst: pending.stageNo });
  }
  // Owner 2026-12-01: no output while dispensing waits for its checker.
  const unverified = await repo.unverifiedIssueCount(tx, order.id);
  if (unverified > 0) {
    throw new AppError('DISPENSING_NOT_VERIFIED', `${unverified} material issue(s) of batch ${order.batchNo} wait for the dispensing checker; verify them first`, { unverified });
  }
  const open = (await repo.outputsOf(tx, order.id)).find((o) => o.status !== 'REJECTED');
  if (open) {
    throw new AppError('ALREADY_EXISTS', `Output of batch ${order.batchNo} is already recorded (${open.status}); a new entry follows only a rejection`, { outputId: open.id });
  }
  // Manufacture starts with the first material issued to the batch (a business date, like every movement date).
  const today = companyToday();
  const issueDates = (await movementsOfDocument(tx, auth.companyId, { refDocType: PROD_ORDER_DOC, refDocId: order.id }))
    .filter((m) => m.movementType === 'ISSUE')
    .map((m) => m.movementDate)
    .sort();
  const firstIssue = issueDates[0] ?? today;
  if (mfgDate > today || mfgDate < firstIssue) {
    throw new AppError('VALIDATION_FAILED', `The manufacturing date is between the first issue (${firstIssue}) and today`, { field: 'mfgDate' });
  }
  const formula = await productionFormula(tx, auth.companyId, order.formulaId);
  if (!formula || formula.yieldMinPct === null || formula.yieldMaxPct === null) {
    throw new AppError('YIELD_RANGE_REQUIRED', `The master formula of batch ${order.batchNo} has no yield range`);
  }
  const { item, qty: theoreticalQty } = await theoreticalOutput(tx, auth.companyId, order);
  if (!item.shelfLifeMonths) {
    throw new AppError('SHELF_LIFE_REQUIRED', `Item ${item.code} has no shelf life in months; the lot's expiry cannot be set`, { itemId: item.id });
  }
  await assertStockLocation(tx, auth.companyId, input.locationId, true);
  const qty = q4(input.qty).toFixed(4);
  const pct = yieldPct(qty, theoreticalQty);
  const inRange = new Decimal(pct).gte(formula.yieldMinPct) && new Decimal(pct).lte(formula.yieldMaxPct);
  return {
    orderId: order.id,
    itemId: item.id,
    qty,
    locationId: input.locationId,
    mfgDate,
    expiryDate: fgExpiryDate(mfgDate, item.shelfLifeMonths),
    theoreticalQty,
    yieldPct: pct,
    yieldMinPct: formula.yieldMinPct,
    yieldMaxPct: formula.yieldMaxPct,
    yieldInRange: inRange,
    notes: input.notes?.trim() || null,
  };
}

async function lockOutputToCheck(tx: Tx, auth: AuthContext, orderId: string, outputId: string, outcome: 'VERIFIED' | 'REJECTED') {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const out = await repo.lockOutput(tx, auth.companyId, outputId);
  if (!out || out.orderId !== order.id) throw new AppError('NOT_FOUND', 'Output entry not found');
  if (out.status !== 'SIGNED') throw new AppError('INVALID_TRANSITION', `This output entry is already ${out.status}`, { status: out.status });
  if (out.createdBy === auth.userId) {
    throw new AppError('SEGREGATION_OF_DUTIES', 'You recorded this output; another person verifies it', { doneBy: out.createdBy });
  }
  if (outcome === 'VERIFIED') {
    if (order.status !== 'IN_PROCESS') {
      throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; output is verified while it is IN_PROCESS`, { status: order.status });
    }
    const unverified = await repo.unverifiedIssueCount(tx, order.id);
    if (unverified > 0) {
      throw new AppError('DISPENSING_NOT_VERIFIED', `${unverified} material issue(s) of batch ${order.batchNo} wait for the dispensing checker; verify them first`, { unverified });
    }
    // Owner 2026-12-04 (PRD-06; 0093): printed packaging reconciled before the output is verified.
    await assertPackagingReconciled(tx, auth.companyId, order);
  }
  return { order, out };
}

/**
 * The verification's bookings: the FG lot in QUARANTINE at the provisional value (materials issued so far, owner Q8),
 * OUTPUT + FG_OUTPUT, the QC sample request. A toll batch's lot is the customer's, with no value (rule 12).
 */
async function bookOutput(tx: Tx, auth: AuthContext, order: repo.ProductionOrderRow, out: repo.ProductionOutputRow) {
  const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
  const toll = order.customerId !== null;
  const issued = (await movementsOfDocument(tx, auth.companyId, doc))
    .filter((m) => m.movementType === 'ISSUE' || m.movementType === 'ISSUE_RETURN')
    .reduce((sum, m) => sum.minus(m.value), new Decimal(0));
  const provisional = money(issued);
  const lot = await createLot(tx, auth, {
    source: 'PRODUCTION_OUTPUT',
    itemId: out.itemId,
    lotNo: order.batchNo,
    mfgDate: out.mfgDate,
    expiryDate: out.expiryDate,
    ...(toll ? { ownerCustomerId: order.customerId!, unitCost: '0' } : { unitCost: fgUnitCost(provisional, out.qty) }),
  });
  const movement = await postMovement(tx, auth, {
    type: 'OUTPUT',
    lotId: lot.id,
    locationId: out.locationId,
    qty: out.qty,
    date: companyToday(),
    ...doc,
    ...(toll ? {} : { value: provisional }),
  });
  await postStockJournal(tx, auth, {
    movements: [movement],
    narration: `Output of batch ${order.batchNo}: ${out.qty} at the provisional value of the materials issued`,
    dimensions: { productionOrderId: order.id },
  });
  await requestSample(tx, auth, { lotId: lot.id, source: 'PRODUCTION_OUTPUT', refDocId: order.id });
  return { lotId: lot.id, movementId: movement.id };
}

async function toDtos(companyId: string, rows: repo.ProductionOutputRow[]): Promise<ProductionOutputDto[]> {
  if (rows.length === 0) return [];
  const names = await productionItemNames(db, companyId, [...new Set(rows.map((r) => r.itemId))]);
  const lots = await lotsByIds(db, companyId, rows.flatMap((r) => (r.lotId ? [r.lotId] : [])));
  const users = await userNames(db, rows.flatMap((r) => [r.createdBy, ...(r.checkedBy ? [r.checkedBy] : [])]));
  // One batch per call: its OUTPUT movements give the value booked at verification.
  const movements = rows.some((r) => r.movementId) ? await movementsOfDocument(db, companyId, { refDocType: PROD_ORDER_DOC, refDocId: rows[0]!.orderId }) : [];
  const values = new Map(rows.flatMap((r) => {
    const m = movements.find((x) => x.id === r.movementId);
    return m ? [[r.id, m.value] as const] : [];
  }));
  return rows.map((r) => {
    const n = names.get(r.itemId);
    const lot = r.lotId ? lots.get(r.lotId) : undefined;
    return {
      id: r.id,
      status: r.status,
      itemId: r.itemId,
      itemCode: n?.code ?? '',
      qty: r.qty,
      uomCode: n?.uomCode ?? '',
      locationId: r.locationId,
      mfgDate: r.mfgDate,
      expiryDate: r.expiryDate,
      theoreticalQty: r.theoreticalQty,
      yieldPct: r.yieldPct,
      yieldMinPct: r.yieldMinPct,
      yieldMaxPct: r.yieldMaxPct,
      yieldInRange: r.yieldInRange,
      notes: r.notes,
      recordedBy: r.createdBy,
      recordedByName: users.get(r.createdBy) ?? null,
      recordedAt: r.createdAt.toISOString(),
      checkedBy: r.checkedBy,
      checkedByName: r.checkedBy ? (users.get(r.checkedBy) ?? null) : null,
      checkedAt: r.checkedAt ? r.checkedAt.toISOString() : null,
      rejectReason: r.rejectReason,
      lotId: r.lotId,
      movementId: r.movementId,
      lotNo: lot?.lotNo ?? null,
      lotStatus: lot?.status ?? null,
      outputValue: values.get(r.id) ?? null,
    };
  });
}
