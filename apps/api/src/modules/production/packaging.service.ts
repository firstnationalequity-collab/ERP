// Printed packaging reconciliation (owner 2026-12-04, PRD-06; 0093).
//   For each printed PM material line of a batch (item type PM marked printed): issued = used + destroyed + returned,
//   in the item's base unit. Issued and returned come from the batch's issue / return rows (0055); Production counts
//   used and destroyed and signs (prod.stage.sign, PERFORMED). The difference may be at most
//   prod.packaging.tolerance_pct per cent of the issued quantity; outside it the reconciliation names an OPEN deviation
//   of the batch (DEVIATION_REQUIRED / DEVIATION_NOT_OPEN). Rows are append-only: a new one for the same item replaces
//   the earlier one (e.g. after a late return).
//   Gate: the checker verifies the output only when every printed item issued to the batch has a newest reconciliation
//   matching its current issues and returns (PACKAGING_NOT_RECONCILED; outputs.service and the DB).
// The DB re-checks each rule (0093).
import { Decimal } from 'decimal.js';
import type { BatchPackagingDto, PackagingLineDto, PackagingReconciliationDto, ReconcilePackagingRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { userNames } from '../../core/access/access.service';
import { productionItemNames, productionPrintedItemIds } from '../masters/production-refs.service';
import { assertOpenDeviationOfBatch, deviationDocNos } from '../qa/deviations.service';
import { packagingTolerancePct } from './production.settings';
import { PRODUCTION_ORDER_TABLE } from './orders.service';
import * as repo from './production.repo';

const q4 = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);

/** Within tolerance: |difference| ≤ issued × tolerance % (rounded to 4 decimals, as the DB does). */
export function withinTolerance(issued: string, difference: string, tolerancePct: Decimal.Value): boolean {
  return new Decimal(difference).abs().lte(q4(new Decimal(issued).times(tolerancePct).dividedBy(100)));
}

/** What the person reconciling signs for. */
export const packagingSubject = (orderId: string, itemId: string, used: string, destroyed: string, deviationId: string | null) =>
  `PACKAGING_RECONCILIATION:${orderId}:${itemId}:${q4(used).toFixed(4)}:${q4(destroyed).toFixed(4)}:${deviationId ?? ''}`;

interface PrintedLine {
  itemId: string;
  issued: Decimal;
  returned: Decimal;
}

/** The batch's printed PM items with their issued (kind ISSUE) and returned (kind RETURN) quantity. */
async function printedLines(q: Queryable, companyId: string, orderId: string): Promise<PrintedLine[]> {
  const materials = await repo.materialsOf(q, [orderId]);
  const printed = await productionPrintedItemIds(q, companyId, materials.map((m) => m.itemId));
  const itemOfMaterial = new Map(materials.map((m) => [m.id, m.itemId]));
  const itemOfPlan = new Map((await repo.lotPlanOf(q, orderId)).map((p) => [p.id, itemOfMaterial.get(p.materialId) ?? '']));
  const lines = new Map<string, PrintedLine>();
  for (const m of materials) {
    if (printed.has(m.itemId) && !lines.has(m.itemId)) lines.set(m.itemId, { itemId: m.itemId, issued: new Decimal(0), returned: new Decimal(0) });
  }
  for (const i of await repo.issuesOf(q, orderId)) {
    const line = lines.get(itemOfPlan.get(i.orderLotId) ?? '');
    if (!line) continue;
    if (i.kind === 'ISSUE') line.issued = line.issued.plus(i.qty);
    else line.returned = line.returned.plus(i.qty);
  }
  return [...lines.values()];
}

const stale = (line: PrintedLine, latest: repo.PackagingReconciliationRow | undefined) =>
  line.issued.gt(0) && (!latest || !line.issued.eq(latest.issuedQty) || !line.returned.eq(latest.returnedQty));

export async function batchPackaging(auth: AuthContext, orderId: string): Promise<BatchPackagingDto> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const lines = await printedLines(db, auth.companyId, order.id);
  const rows = await repo.packagingReconciliationsOf(db, order.id);
  const names = await productionItemNames(db, auth.companyId, lines.map((l) => l.itemId));
  const users = await userNames(db, rows.map((r) => r.createdBy));
  const devNos = await deviationDocNos(db, auth.companyId, rows.flatMap((r) => (r.deviationId ? [r.deviationId] : [])));
  const dto = (r: repo.PackagingReconciliationRow): PackagingReconciliationDto => ({
    id: r.id,
    issuedQty: r.issuedQty,
    returnedQty: r.returnedQty,
    usedQty: r.usedQty,
    destroyedQty: r.destroyedQty,
    differenceQty: r.differenceQty,
    tolerancePct: r.tolerancePct,
    withinTolerance: r.withinTolerance,
    deviationId: r.deviationId,
    deviationDocNo: r.deviationId ? (devNos.get(r.deviationId) ?? null) : null,
    notes: r.notes,
    recordedBy: r.createdBy,
    recordedByName: users.get(r.createdBy) ?? null,
    recordedAt: r.createdAt.toISOString(),
  });
  const out: PackagingLineDto[] = lines.map((l) => {
    const latest = rows.filter((r) => r.itemId === l.itemId).at(-1);
    const n = names.get(l.itemId);
    return {
      itemId: l.itemId,
      itemCode: n?.code ?? '',
      itemName: n?.name ?? '',
      uomCode: n?.uomCode ?? '',
      issuedQty: l.issued.toFixed(4),
      returnedQty: l.returned.toFixed(4),
      latest: latest ? dto(latest) : null,
      needsReconciliation: stale(l, latest),
    };
  });
  return { tolerancePct: new Decimal(await packagingTolerancePct(db, auth.companyId)).toFixed(4), lines: out };
}

export async function reconcilePackaging(auth: AuthContext, orderId: string, input: ReconcilePackagingRequest, meta: RequestMeta): Promise<BatchPackagingDto> {
  if (input.signature.meaning !== 'PERFORMED') throw new AppError('VALIDATION_FAILED', 'The person who reconciles the packaging signs with the meaning PERFORMED');
  await withTransaction(txContext(auth), (tx) => checkReconcilable(tx, auth, orderId, input));
  const proof = await verifySignature(auth, input.signature, meta, packagingSubject(orderId, input.itemId, input.usedQty, input.destroyedQty, input.deviationId ?? null));
  await withTransaction(txContext(auth, input.signature.reason), async (tx) => {
    const v = await checkReconcilable(tx, auth, orderId, input);
    const sig = await recordSignature(tx, proof, { table: PRODUCTION_ORDER_TABLE, id: orderId }, ['PERFORMED']);
    await repo.insertPackagingReconciliation(tx, { ...v, esignId: sig.id });
  });
  return batchPackaging(auth, orderId);
}

async function checkReconcilable(tx: Tx, auth: AuthContext, orderId: string, input: ReconcilePackagingRequest) {
  const order = await repo.lockOrder(tx, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  if (order.status !== 'IN_PROCESS') {
    throw new AppError('INVALID_TRANSITION', `Batch ${order.batchNo} is ${order.status}; printed packaging is reconciled while it is IN_PROCESS`, { status: order.status });
  }
  if ((await repo.outputsOf(tx, order.id)).some((o) => o.status === 'VERIFIED')) {
    throw new AppError('RECORD_LOCKED', `The output of batch ${order.batchNo} is verified; its packaging reconciliation is closed`);
  }
  // Issues and returns of the batch wait while the reconciliation is written.
  await repo.lockLotPlan(tx, order.id);
  const line = (await printedLines(tx, auth.companyId, order.id)).find((l) => l.itemId === input.itemId);
  if (!line) throw new AppError('VALIDATION_FAILED', 'Only a printed packaging material of the batch is reconciled', { field: 'itemId' });
  const used = q4(input.usedQty);
  const destroyed = q4(input.destroyedQty);
  const difference = line.issued.minus(used).minus(destroyed).minus(line.returned);
  const tolerancePct = new Decimal(await packagingTolerancePct(tx, auth.companyId));
  const within = withinTolerance(line.issued.toFixed(4), difference.toFixed(4), tolerancePct);
  let deviationId: string | null = null;
  if (!within) {
    if (!input.deviationId) {
      throw new AppError(
        'DEVIATION_REQUIRED',
        `Printed packaging does not reconcile: difference ${difference.toFixed(4)} is outside ${tolerancePct.toFixed(4)} % of ${line.issued.toFixed(4)} issued; name an OPEN deviation of batch ${order.batchNo}`,
        { differenceQty: difference.toFixed(4) },
      );
    }
    deviationId = (await assertOpenDeviationOfBatch(tx, auth.companyId, order.id, input.deviationId)).id;
  } else if (input.deviationId) {
    throw new AppError('VALIDATION_FAILED', 'A deviation is named only when the difference is outside the tolerance', { field: 'deviationId' });
  }
  return {
    orderId: order.id,
    itemId: line.itemId,
    issuedQty: line.issued.toFixed(4),
    returnedQty: line.returned.toFixed(4),
    usedQty: used.toFixed(4),
    destroyedQty: destroyed.toFixed(4),
    differenceQty: difference.toFixed(4),
    tolerancePct: tolerancePct.toFixed(4),
    withinTolerance: within,
    deviationId,
    notes: input.notes?.trim() || null,
  };
}

/** For outputs.service: refuses output verification while a printed item issued to the batch is not reconciled. */
export async function assertPackagingReconciled(tx: Tx, companyId: string, order: { id: string; batchNo: string }): Promise<void> {
  const lines = await printedLines(tx, companyId, order.id);
  const rows = await repo.packagingReconciliationsOf(tx, order.id);
  const open = lines.filter((l) => stale(l, rows.filter((r) => r.itemId === l.itemId).at(-1)));
  if (open.length > 0) {
    const names = await productionItemNames(tx, companyId, open.map((l) => l.itemId));
    const codes = open.map((l) => names.get(l.itemId)?.code ?? l.itemId);
    throw new AppError('PACKAGING_NOT_RECONCILED', `Reconcile the printed packaging of batch ${order.batchNo} (${codes.join(', ')}) before the output is verified`, { items: codes });
  }
}
