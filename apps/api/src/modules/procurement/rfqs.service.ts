import { ConvertPrRequest, RfqStatus, type AwardRfqRequest, type CreateRfqRequest, type RecordRfqOffer, type RfqDto } from '@albert/shared';
import { Decimal } from 'decimal.js';
import { db, withTransaction, type Tx } from '../../db/client';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { assertPurchVendor, purchVendors } from '../masters/purch-refs.service';
import { rateOn } from '../finance/rates.service';
import { getPo, lineAmount } from './orders.service';
import { convertPrInTx } from './requisitions.service';
import { findPr, prLinesOf, requisitionLineQuantities } from './procurement.repo';
import { rfqMinimumValue } from './procurement.settings';
import * as repo from './rfqs.repo';

const table = 'purch.rfqs';
const approvalType = 'RFQ_WAIVER';
const manage = 'purch.po.manage';
const approve = 'purch.po.approve';
const moves = defineTransitions<RfqStatus>({
  entityTable: table, statuses: RfqStatus,
  moves: [
    { from: null, to: 'OPEN', permission: manage },
    { from: 'OPEN', to: 'WAIVER_PENDING', permission: manage, reasonRequired: true },
    { from: 'WAIVER_PENDING', to: 'OPEN', permission: approve, reasonRequired: true },
    { from: 'WAIVER_PENDING', to: 'WAIVED', permission: approve },
    { from: 'OPEN', to: 'AWARDED', permission: manage },
    { from: 'WAIVED', to: 'AWARDED', permission: manage },
  ],
});
async function lock(tx: Tx, auth: AuthContext, id: string) {
  const row = await repo.lock(tx, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'RFQ not found');
  return row;
}
registerApprovalHandler(approvalType, {
  async assertMayApprove(tx, approval, actor) {
    const rfq = await lock(tx, actor, approval.docId);
    if (rfq.createdBy === actor.userId) throw new AppError('SEGREGATION_OF_DUTIES', 'The RFQ creator cannot approve the waiver');
  },
  async onApproved(tx, approval, actor) {
    await transition(tx, moves, { entityId: approval.docId, to: 'WAIVED', actor });
  },
  async onRejected(tx, approval, actor, reason) {
    await transition(tx, moves, { entityId: approval.docId, to: 'OPEN', actor, reason });
  },
});

export const listRfqs = (auth: AuthContext, page: number, size: number, status?: RfqStatus, search?: string) =>
  repo.list(db, auth.companyId, page, size, status, search);

function value(lines: { prLineId: string; qty: string }[], prices: Record<string, string>) {
  return lines.reduce((sum, line) => sum.plus(lineAmount(line.qty, prices[line.prLineId]!)), new Decimal(0));
}
export async function getRfq(auth: AuthContext, id: string): Promise<RfqDto> {
  const row = await repo.find(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'RFQ not found');
  const [lines, offers, minValue] = await Promise.all([
    repo.lines(db, id), repo.offers(db, id), rfqMinimumValue(db, auth.companyId),
  ]);
  const vendors = await purchVendors(db, auth.companyId, offers.map((offer) => offer.vendorId));
  const rateKeys = [...new Map(offers.flatMap(({ currency, quoteDate }) => currency && quoteDate
    ? [[`${currency}/${quoteDate}`, { currency, quoteDate }] as const] : [])).values()];
  const rates = new Map(await Promise.all(rateKeys.map(async ({ currency, quoteDate }) => {
    try {
      return [`${currency}/${quoteDate}`, (await rateOn(db, auth.companyId, currency, quoteDate)).rate] as const;
    } catch (error) {
      if (error instanceof AppError && error.code === 'RATE_MISSING') return [`${currency}/${quoteDate}`, null] as const;
      throw error;
    }
  })));
  return { ...row, lines, minValue, offers: offers.map(({ id, vendorId, quoteNo, quoteDate, currency, deliveryDate, prices }) => {
    const total = prices ? value(lines, prices) : null;
    const rate = rates.get(`${currency}/${quoteDate}`);
    return { id, vendorId, vendorName: vendors.get(vendorId)?.name ?? '', quoteNo, quoteDate, currency, deliveryDate, prices,
      total: total?.toFixed(2) ?? null, totalPkr: total && rate ? total.times(rate).toFixed(2) : null };
  }) };
}
export async function createRfq(auth: AuthContext, input: CreateRfqRequest) {
  const id = await withTransaction(txContext(auth, 'create RFQ'), async (tx) => {
    const pr = await findPr(tx, auth.companyId, input.prId, true);
    if (!pr || !['SUBMITTED', 'CONVERTED'].includes(pr.status)) throw new AppError('INVALID_TRANSITION', 'RFQ needs an approved requisition');
    const ids = input.lines.map((line) => line.prLineId);
    if (new Set(ids).size !== ids.length || new Set(input.vendorIds).size !== input.vendorIds.length) {
      throw new AppError('VALIDATION_FAILED', 'Choose distinct requisition lines and vendors');
    }
    const prRows = new Map((await prLinesOf(tx, [pr.id])).map((line) => [line.id, line.qty]));
    const quantities = await requisitionLineQuantities(tx, ids);
    for (const line of input.lines) {
      const planned = prRows.get(line.prLineId);
      const used = quantities.get(line.prLineId);
      if (!planned || !used || new Decimal(line.qty).gt(new Decimal(planned).plus(used.excess).minus(used.ordered))) {
        throw new AppError('VALIDATION_FAILED', 'RFQ quantity exceeds the open requisition line', { prLineId: line.prLineId });
      }
    }
    for (const vendorId of input.vendorIds) await assertPurchVendor(tx, auth.companyId, vendorId);
    const requestDate = companyToday();
    const id = await repo.insert(tx, input, await nextDocNo(tx, 'RFQ', requestDate), requestDate);
    await recordInitialStatus(tx, moves, { entityId: id, to: 'OPEN', actor: auth });
    return id;
  });
  return getRfq(auth, id);
}
export async function recordOffer(auth: AuthContext, id: string, offerId: string, input: RecordRfqOffer) {
  await withTransaction(txContext(auth, 'record vendor offer'), async (tx) => {
    const row = await lock(tx, auth, id);
    if (row.status !== 'OPEN' && row.status !== 'WAIVED') throw new AppError('RECORD_LOCKED', 'RFQ is locked');
    const offer = (await repo.offers(tx, id)).find((entry) => entry.id === offerId);
    if (!offer || offer.quoteNo) throw new AppError('RECORD_LOCKED', 'An invited vendor may submit one quote');
    if (input.quoteDate < row.requestDate || input.quoteDate > companyToday() || (input.deliveryDate && input.deliveryDate < input.quoteDate)) {
      throw new AppError('VALIDATION_FAILED', 'Quote date must be from the request through today, and delivery cannot precede the quote');
    }
    const lines = await repo.lines(tx, id);
    if (Object.keys(input.prices).length !== lines.length || lines.some((line) => !Object.hasOwn(input.prices, line.prLineId))) {
      throw new AppError('VALIDATION_FAILED', 'Enter a price for every requested requisition line');
    }
    await repo.recordOffer(tx, offerId, input);
  });
  return getRfq(auth, id);
}
export async function requestWaiver(auth: AuthContext, id: string, reason: string) {
  await withTransaction(txContext(auth, reason), async (tx) => {
    const row = await lock(tx, auth, id);
    await transition(tx, moves, { entityId: id, to: 'WAIVER_PENDING', actor: auth, reason, alsoSet: { waiver_reason: reason } });
    await startApproval(tx, auth, { docType: approvalType, docTable: table, docId: id, docNo: row.docNo, value: { measure: 'NONE' } });
  });
  return getRfq(auth, id);
}
export async function awardRfq(auth: AuthContext, id: string, input: AwardRfqRequest) {
  const poId = await withTransaction(txContext(auth, 'award RFQ and create purchase order'), async (tx) => {
    const row = await lock(tx, auth, id);
    if (row.status !== 'OPEN' && row.status !== 'WAIVED') throw new AppError('INVALID_TRANSITION', 'RFQ must be open or have an approved waiver');
    const [lines, offers, minimum] = await Promise.all([repo.lines(tx, id), repo.offers(tx, id), rfqMinimumValue(tx, auth.companyId)]);
    const offer = offers.find((entry) => entry.id === input.offerId);
    if (!offer?.prices || !offer.currency || !offer.quoteDate) throw new AppError('VALIDATION_FAILED', 'Select a recorded vendor quote');
    if (input.poDate < offer.quoteDate) throw new AppError('VALIDATION_FAILED', 'PO date cannot precede the selected quote');
    const rate = (await rateOn(tx, auth.companyId, offer.currency, input.poDate)).rate;
    const amount = value(lines, offer.prices).times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (minimum !== null && amount.gt(minimum) && row.status !== 'WAIVED' && offers.filter((entry) => entry.quoteNo).length < 3) {
      throw new AppError('INVALID_TRANSITION', 'Three vendor quotes or an approved waiver are required for this PO');
    }
    const vendor = await assertPurchVendor(tx, auth.companyId, offer.vendorId);
    const prices = offer.prices;
    const order = ConvertPrRequest.parse({ vendorId: vendor.id, poDate: input.poDate, currency: offer.currency,
      poType: vendor.isForeign || offer.currency !== 'PKR' || input.incoterm ? 'IMPORT' : 'LOCAL',
      incoterm: input.incoterm, deliveryDate: offer.deliveryDate,
      lines: lines.map(({ prLineId, qty }) => ({ prLineId, qty, unitPrice: prices[prLineId] })),
    });
    const poId = await convertPrInTx(tx, auth, row.prId, order);
    await transition(tx, moves, { entityId: id, to: 'AWARDED', actor: auth, alsoSet: { selected_offer_id: offer.id, po_id: poId } });
    return poId;
  });
  return getPo(auth, poId);
}
