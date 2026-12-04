import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import { DeliveryStatus, type CreateDeliveryRequest, type DispatchDeliveryRequest, type PickDeliveryRequest, type ReceiveReturnRequest } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { attachmentIdsOf, cleanFileName, download, registerAttachmentTarget, storeGeneratedFile } from '../../core/attachments/attachments.service';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import {
  assertDeliveryLot, createReturnLot, fefoCandidates, lockLotForDecision, lotsByIds, postMovement, quantity,
  releaseReservation, reservationsOfDocument, reserveDeliveryPick,
} from '../../engines/inventory';
import { postStockJournal } from '../../engines/posting';
import { unitFactor } from '../masters/costing-refs.service';
import { activeDeliveryLocations, assertSalesCustomer, salesCustomers, salesProducts } from '../masters/sales-refs.service';
import { renderDeliveryNote } from './deliveries.pdf';
import * as repo from './deliveries.repo';
import { SalesOrderMoves } from './orders.service';
import { findSalesOrder, salesOrderLinesOf } from './sales.repo';

const TABLE = 'sales.delivery_orders';
const DOC = 'DELIVERY_ORDER';
export const DELIVERY_VIEW = 'fg.view';
export const DELIVERY_MANAGE = 'fg.delivery.manage';
export const DISPATCH = 'fg.gatepass.approve';

const moves = defineTransitions<DeliveryStatus>({
  entityTable: TABLE, statuses: DeliveryStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: DELIVERY_MANAGE },
    { from: 'DRAFT', to: 'PICKED', permission: DELIVERY_MANAGE },
    { from: 'DRAFT', to: 'CANCELLED', permission: DELIVERY_MANAGE, reasonRequired: true },
    { from: 'PICKED', to: 'CANCELLED', permission: DELIVERY_MANAGE, reasonRequired: true },
    { from: 'PICKED', to: 'DISPATCHED', permission: DISPATCH, esign: ['APPROVED'], reasonRequired: true },
  ],
});
registerAttachmentTarget(TABLE, {
  readPermission: DELIVERY_VIEW, writePermission: DISPATCH, gmp: true,
  exists: repo.deliveryExists,
});
registerAttachmentTarget('sales.dispatch_evidence', {
  readPermission: DELIVERY_VIEW, writePermission: DISPATCH, gmp: false, exists: repo.proofTargetExists,
});

const ref = (id: string) => ({ refDocId: id, refDocType: DOC });
const total = (values: string[]) => values.reduce((sum, v) => sum.plus(v), new Decimal(0));
const canDeliver = (status: string) => status === 'CONFIRMED' || status === 'PARTIALLY_DELIVERED';
const pickKey = (p: { lineId: string; lotId: string; locationId: string }) => `${p.lineId}:${p.lotId}:${p.locationId}`;

async function findDelivery(q: Queryable, auth: AuthContext, id: string) {
  const delivery = await repo.delivery(q, auth.companyId, id);
  if (!delivery) throw new AppError('NOT_FOUND', 'Delivery order not found');
  return delivery;
}

async function lockDelivery(tx: Tx, auth: AuthContext, id: string) {
  const existing = await findDelivery(tx, auth, id);
  const order = (await findSalesOrder(tx, auth.companyId, existing.orderId, true))!;
  const delivery = (await repo.delivery(tx, auth.companyId, id, true))!;
  return { order, delivery };
}

export async function listDeliveries(auth: AuthContext, search?: string, dispatchedOnly = false) {
  const rows = await repo.deliveries(db, auth.companyId, search, dispatchedOnly);
  const customers = await salesCustomers(db, auth.companyId, rows.map((row) => row.customerId));
  return rows.map(({ delivery, orderNo, customerId }) => ({ ...delivery, orderNo, customerName: customers.get(customerId)?.name }));
}

export async function deliverySources(auth: AuthContext, search?: string) {
  const orders = await repo.openOrders(db, auth.companyId, search);
  const customers = await salesCustomers(db, auth.companyId, orders.map((o) => o.customerId));
  return orders.map((order) => ({ ...order, customerName: customers.get(order.customerId)?.name }));
}

export async function deliverySource(auth: AuthContext, id: string) {
  const order = await findSalesOrder(db, auth.companyId, id);
  if (!order) throw new AppError('NOT_FOUND', 'Sales order not found');
  if (!canDeliver(order.status)) throw new AppError('INVALID_TRANSITION', 'Delivery requires an open confirmed sales order');
  const rows = await repo.openQuantities(db, id);
  const products = await salesProducts(db, auth.companyId, rows.map(({ line }) => line.itemId));
  return rows.map(({ line, openQty }) => ({ id: line.id, openQty, itemName: products.get(line.itemId)?.name, lineNo: line.lineNo }));
}

export async function getDelivery(auth: AuthContext, id: string) {
  const delivery = await findDelivery(db, auth, id);
  const order = (await findSalesOrder(db, auth.companyId, delivery.orderId))!;
  const lines = await repo.lines(db, id);
  const picks = await repo.picks(db, id);
  const products = await salesProducts(db, auth.companyId, lines.map(({ salesLine }) => salesLine.itemId));
  const lots = await lotsByIds(db, auth.companyId, picks.map(({ pick }) => pick.lotId));
  const customers = await salesCustomers(db, auth.companyId, [order.customerId]);
  return {
    ...delivery, orderNo: order.docNo, customerName: customers.get(order.customerId)?.name,
    dispatchEvidence: await repo.evidence(db, auth.companyId, delivery.id) ?? null,
    lines: lines.map(({ line, salesLine }) => ({ ...line, itemName: products.get(salesLine.itemId)?.name, lineNo: salesLine.lineNo })),
    picks: picks.map(({ pick, returned }) => ({ ...pick, lotNo: lots.get(pick.lotId)?.lotNo, returnable: quantity(new Decimal(pick.qty).minus(returned)) })),
  };
}

export async function createDelivery(auth: AuthContext, request: CreateDeliveryRequest) {
  const id = await withTransaction(txContext(auth), async (tx) => {
    const order = await findSalesOrder(tx, auth.companyId, request.orderId, true);
    if (!order) throw new AppError('NOT_FOUND', 'Sales order not found');
    if (!canDeliver(order.status)) throw new AppError('INVALID_TRANSITION', 'Delivery requires an open confirmed sales order');
    const lines = new Map((await repo.openQuantities(tx, order.id)).map((row) => [row.line.id, row]));
    const products = await salesProducts(tx, auth.companyId, [...lines.values()].map(({ line }) => line.itemId));
    const seen = new Set<string>();
    const prepared = [];
    for (const { orderLineId, qty } of request.lines) {
      const row = lines.get(orderLineId);
      if (!row || seen.has(orderLineId)) throw new AppError('VALIDATION_FAILED', 'Select each sales order line once');
      seen.add(orderLineId);
      if (new Decimal(qty).gt(row.openQty)) throw new AppError('DELIVERY_EXCEEDS_OPEN', 'The requested quantity exceeds the open sales order quantity', { orderLineId, openQty: row.openQty });
      const product = products.get(row.line.itemId);
      if (!product) throw new AppError('VALIDATION_FAILED', 'Delivery requires a finished-goods product');
      const factor = await unitFactor(tx, auth.companyId, product.itemId, row.line.uomId, product.baseUomId);
      if (!factor) throw new AppError('UNIT_NOT_CONVERTIBLE', 'The sales quantity cannot be converted to the stock unit');
      const converted = factor.times(qty);
      const baseQty = quantity(converted);
      if (new Decimal(baseQty).isZero()) throw new AppError('VALIDATION_FAILED', 'The delivery quantity is below the stock precision');
      prepared.push({ orderLineId, qty, baseQty, ownerCustomerId: product.customerId });
    }
    const row = await repo.insertDelivery(tx, { orderId: order.id, docNo: await nextDocNo(tx, DOC), status: 'DRAFT' });
    await recordInitialStatus(tx, moves, { actor: auth, entityId: row.id, to: 'DRAFT' });
    await repo.insertLines(tx, prepared.map((line) => ({ ...line, deliveryId: row.id })));
    return row.id;
  });
  return getDelivery(auth, id);
}

type PlanRow = { lineId: string; lotId: string; locationId: string; qty: string; lotNo: string; expiryDate: string | null };
async function pickPlan(q: Queryable, auth: AuthContext, id: string) {
  const lines = await repo.lines(q, id);
  const locations = await activeDeliveryLocations(q, auth.companyId);
  const locationIds = locations.map((location) => location.id);
  const proposed: PlanRow[] = [];
  const plannedLots = new Map<string, Decimal>();
  const plannedBins = new Map<string, Decimal>();
  const rows = [];
  for (const { line, salesLine } of lines) {
    const eligible = await fefoCandidates(q, auth.companyId, {
      purpose: 'DISPATCH', asOf: companyToday(), itemId: salesLine.itemId, ownerCustomerId: line.ownerCustomerId, locationIds,
    });
    const holds = new Map((await repo.pickedByLocation(q, auth.companyId, eligible.map((lot) => lot.lotId)))
      .map((held) => [`${held.lotId}:${held.locationId}`, held.qty]));
    const candidates = eligible.flatMap((lot) => {
      const locations = lot.locations.map((loc) => ({
        ...loc, qty: quantity(Decimal.max(new Decimal(loc.qty).minus(holds.get(`${lot.lotId}:${loc.locationId}`) ?? 0), 0)),
      })).filter((loc) => new Decimal(loc.qty).gt(0));
      const available = Decimal.min(lot.available, total(locations.map((loc) => loc.qty)));
      return available.gt(0) ? [{ ...lot, available: quantity(available), locations }] : [];
    });
    let remaining = new Decimal(line.baseQty);
    for (const lot of candidates) {
      let free = new Decimal(lot.available).minus(plannedLots.get(lot.lotId) ?? 0);
      for (const location of lot.locations) {
        const binKey = `${lot.lotId}:${location.locationId}`;
        const picked = Decimal.min(free, remaining, new Decimal(location.qty).minus(plannedBins.get(binKey) ?? 0));
        if (picked.lte(0)) continue;
        proposed.push({ lineId: line.id, lotId: lot.lotId, lotNo: lot.lotNo, expiryDate: lot.expiryDate, locationId: location.locationId, qty: quantity(picked) });
        free = free.minus(picked);
        remaining = remaining.minus(picked);
        plannedLots.set(lot.lotId, (plannedLots.get(lot.lotId) ?? new Decimal(0)).plus(picked));
        plannedBins.set(binKey, (plannedBins.get(binKey) ?? new Decimal(0)).plus(picked));
      }
    }
    rows.push({ lineId: line.id, candidates, shortage: quantity(remaining) });
  }
  return { rows, proposed, locations };
}

export async function proposedPicks(auth: AuthContext, id: string) {
  const delivery = await findDelivery(db, auth, id);
  if (delivery.status !== 'DRAFT') throw new AppError('INVALID_TRANSITION', 'Only a draft delivery can be picked');
  return pickPlan(db, auth, id);
}

export async function pickDelivery(auth: AuthContext, id: string, request: PickDeliveryRequest) {
  await withTransaction(txContext(auth, request.reason), async (tx) => {
    const { delivery, order } = await lockDelivery(tx, auth, id);
    if (delivery.status !== 'DRAFT' || !canDeliver(order.status)) throw new AppError('INVALID_TRANSITION', 'Only an open draft delivery can be picked');
    const lines = await repo.lines(tx, id);
    const lineMap = new Map(lines.map((row) => [row.line.id, row]));
    const candidates = await pickPlan(tx, auth, id);
    const lockIds = new Set([...request.picks.map((p) => p.lotId), ...candidates.rows.flatMap((r) => r.candidates.map((c) => c.lotId))]);
    for (const lotId of [...lockIds].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
      await lockLotForDecision(tx, auth.companyId, lotId);
    }
    const plan = await pickPlan(tx, auth, id);
    const used = new Set<string>();
    const held = new Map<string, { qty: Decimal; itemId: string; ownerCustomerId: string | null }>();
    const locations = new Map<string, Decimal>();
    for (const pick of request.picks) {
      const row = lineMap.get(pick.lineId);
      if (!row || used.has(pickKey(pick))) throw new AppError('VALIDATION_FAILED', 'Choose one quantity for each line, lot and location');
      used.add(pickKey(pick));
      await assertDeliveryLot(tx, auth.companyId, pick.lotId, row.salesLine.itemId, row.line.ownerCustomerId);
      const candidate = plan.rows.find((p) => p.lineId === pick.lineId)?.candidates.find((c) => c.lotId === pick.lotId);
      const bin = candidate?.locations.find((loc) => loc.locationId === pick.locationId);
      const binKey = `${pick.lotId}:${pick.locationId}`;
      const atBin = (locations.get(binKey) ?? new Decimal(0)).plus(pick.qty);
      const forLot = (held.get(pick.lotId)?.qty ?? new Decimal(0)).plus(pick.qty);
      if (!candidate || !bin || atBin.gt(bin.qty) || forLot.gt(candidate.available)) {
        throw new AppError('INSUFFICIENT_STOCK', 'The pick exceeds the free stock in this lot or location', { lotId: pick.lotId, locationId: pick.locationId });
      }
      locations.set(binKey, atBin);
      held.set(pick.lotId, { qty: forLot, itemId: row.salesLine.itemId, ownerCustomerId: row.line.ownerCustomerId });
    }
    for (const { line } of lines) {
      if (!total(request.picks.filter((p) => p.lineId === line.id).map((p) => p.qty)).eq(line.baseQty)) {
        throw new AppError('VALIDATION_FAILED', 'Pick the full quantity of each delivery line', { lineId: line.id });
      }
    }
    const lotTotals = (picks: PickDeliveryRequest['picks']) => {
      const sums = new Map<string, Decimal>();
      for (const p of picks) {
        const key = `${p.lineId}:${p.lotId}`;
        sums.set(key, (sums.get(key) ?? new Decimal(0)).plus(p.qty));
      }
      return sums;
    };
    const expected = lotTotals(plan.proposed);
    const actual = lotTotals(request.picks);
    const override = [...actual].some(([key, qty]) => !qty.eq(expected.get(key) ?? 0));
    if (override && !request.reason) throw new AppError('FEFO_VIOLATION', 'Record a reason to override FEFO');
    await repo.insertPicks(tx, request.picks.map((pick) => ({ ...pick, overrideReason: override ? request.reason : null })));
    for (const [lotId, { qty, itemId, ownerCustomerId }] of held) {
      await reserveDeliveryPick(tx, auth, { ...ref(id), lotId, qty: quantity(qty), itemId, ownerCustomerId });
    }
    await transition(tx, moves, { actor: auth, entityId: id, to: 'PICKED', reason: request.reason, alsoSet: { picked_by: auth.userId } });
  });
  return getDelivery(auth, id);
}

export async function cancelDelivery(auth: AuthContext, id: string, reason: string) {
  await withTransaction(txContext(auth, reason), async (tx) => {
    const { delivery } = await lockDelivery(tx, auth, id);
    if (delivery.status !== 'DRAFT' && delivery.status !== 'PICKED') throw new AppError('INVALID_TRANSITION', 'Only an unshipped delivery can be cancelled');
    for (const reservation of await reservationsOfDocument(tx, auth.companyId, ref(id))) {
      if (new Decimal(reservation.qty).gt(0)) await releaseReservation(tx, auth, { ...ref(id), lotId: reservation.lotId });
    }
    await transition(tx, moves, { actor: auth, entityId: id, to: 'CANCELLED', reason });
  });
  return getDelivery(auth, id);
}

export async function dispatchDelivery(auth: AuthContext, id: string, input: DispatchDeliveryRequest, meta: RequestMeta) {
  const check = (delivery: repo.DeliveryRow) => {
    if (delivery.status !== 'PICKED') throw new AppError('INVALID_TRANSITION', 'Pick the delivery before dispatch');
    if (delivery.pickedBy === auth.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'The picker cannot dispatch the delivery');
  };
  if (!auth.permissions.has(DISPATCH)) throw new AppError('FORBIDDEN', 'Dispatch requires Warehouse Manager approval');
  check(await findDelivery(db, auth, id));
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Sign the dispatch as APPROVED');
  const proof = await verifySignature(auth, input.signature, meta);
  await withTransaction(txContext(auth, proof.reason), async (tx) => {
    const { order, delivery } = await lockDelivery(tx, auth, id);
    check(delivery);
    if (!canDeliver(order.status)) throw new AppError('INVALID_TRANSITION', 'The sales order is no longer open');
    const customer = await assertSalesCustomer(tx, auth.companyId, order.customerId);
    const lines = await repo.lines(tx, id);
    const items = new Map(lines.map(({ line, salesLine }) => [line.id, salesLine.itemId]));
    const picks = await repo.picks(tx, id);
    const signature = await recordSignature(tx, proof, { table: TABLE, id }, ['APPROVED']);
    const transport = { vehicle: input.vehicle, driver: input.driver, transporter: input.transporter };
    await repo.createEvidence(tx, { deliveryId: id, ...transport });
    const movements = [];
    for (const { pick, line } of picks) {
      await assertDeliveryLot(tx, auth.companyId, pick.lotId, items.get(pick.lineId)!, line.ownerCustomerId);
      movements.push(await postMovement(tx, auth, {
        ...ref(id), type: 'DISPATCH', lotId: pick.lotId, locationId: pick.locationId, qty: pick.qty,
        date: companyToday(), customerId: customer.id, consumeReservation: ref(id),
      }));
    }
    await postStockJournal(tx, auth, { movements, narration: `Dispatch ${delivery.docNo}` });
    const fileName = cleanFileName(`${delivery.docNo}.pdf`);
    const pdf = await renderDeliveryNote(tx, auth.companyId, delivery, order, customer, lines, picks.map(({ pick }) => pick), signature.id, transport);
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    await transition(tx, moves, {
      actor: auth, entityId: id, to: 'DISPATCHED', signature,
      alsoSet: { dispatched_by: auth.userId, dispatch_esign_id: signature.id, file_name: fileName, checksum: sha256 },
    });
    for (const { line } of lines) await repo.recordDispatched(tx, line);
    const fulfilled = (await salesOrderLinesOf(tx, [order.id])).every((line) => new Decimal(line.dispatchedQty).eq(line.qty));
    const next = fulfilled ? 'DELIVERED' : 'PARTIALLY_DELIVERED';
    if (order.status !== next) await transition(tx, SalesOrderMoves, { actor: auth, entityId: order.id, to: next });
    await storeGeneratedFile(tx, { recordTable: TABLE, recordId: id, fileName, contentType: 'application/pdf', bytes: pdf, description: `Delivery note ${delivery.docNo}` });
  });
  return getDelivery(auth, id);
}

export async function openDeliveryProof(auth: AuthContext, id: string) {
  return withTransaction(txContext(auth, 'open delivery proof'), async (tx) => {
    const row = await repo.delivery(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'Delivery order not found');
    if (row.status !== 'DISPATCHED') throw new AppError('INVALID_TRANSITION', 'Dispatch the delivery before recording proof');
    const existing = await repo.evidence(tx, auth.companyId, id);
    if (existing) return existing;
    await repo.createEvidence(tx, { deliveryId: id });
    return (await repo.evidence(tx, auth.companyId, id))!;
  });
}

export async function deliveryNote(auth: AuthContext, id: string) {
  const row = await findDelivery(db, auth, id);
  if (row.status !== 'DISPATCHED' || !row.fileName) throw new AppError('NOT_FOUND', 'Dispatch the delivery to issue its note');
  const attachmentId = (await attachmentIdsOf(db, auth.companyId, TABLE, [row.id])).get(row.id);
  if (!attachmentId) throw new AppError('FILE_INTEGRITY_FAILED', 'The stored delivery note is missing');
  const { bytes, meta } = await download(auth, attachmentId);
  if (meta.sha256 !== row.sha256) throw new AppError('FILE_INTEGRITY_FAILED', 'The delivery note does not match its checksum');
  return { bytes, fileName: row.fileName };
}

export async function returnLocations(auth: AuthContext) {
  return (await activeDeliveryLocations(db, auth.companyId)).filter((location) => location.isReturnsArea);
}

export async function listReturns(auth: AuthContext) {
  const rows = await repo.returns(db, auth.companyId);
  const lots = await lotsByIds(db, auth.companyId, rows.map((row) => row.receipt.lotId));
  return rows.map((row) => ({ ...row, lotNo: lots.get(row.receipt.lotId)?.lotNo ?? null, lotStatus: lots.get(row.receipt.lotId)?.status ?? null }));
}

export async function receiveReturn(auth: AuthContext, deliveryId: string, request: ReceiveReturnRequest) {
  return withTransaction(txContext(auth, request.reason), async (tx) => {
    const { delivery, order } = await lockDelivery(tx, auth, deliveryId);
    if (delivery.status !== 'DISPATCHED') throw new AppError('INVALID_TRANSITION', 'Receive returns against a dispatched delivery');
    const row = (await repo.picks(tx, deliveryId)).find(({ pick }) => pick.id === request.pickId);
    if (!row) throw new AppError('NOT_FOUND', 'Dispatched pick not found');
    if (new Decimal(request.qty).plus(row.returned).gt(row.pick.qty)) {
      throw new AppError('RETURN_EXCEEDS_DISPATCH', 'The return exceeds the remaining quantity of this delivery pick');
    }
    const lot = await createReturnLot(tx, auth, { originalLotId: row.pick.lotId });
    const movement = await postMovement(tx, auth, {
      type: 'SALES_RETURN', lotId: lot.id, locationId: request.locationId, qty: request.qty, date: companyToday(),
      customerId: order.customerId, refDocType: 'RETURN_RECEIPT', refDocId: lot.id,
    });
    const docNo = await nextDocNo(tx, 'RETURN_RECEIPT');
    const receipt = await repo.insertReturn(tx, { docNo, pickId: row.pick.id, movementId: movement.id, lotId: lot.id, qty: request.qty, reason: request.reason });
    await postStockJournal(tx, auth, { movements: [movement], narration: `Sales return ${docNo}` });
    return { ...receipt, lotNo: lot.lotNo, lotStatus: lot.status };
  });
}
