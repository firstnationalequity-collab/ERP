// Sales orders (architecture §3 "Sales order over credit limit", §4 "Sales order", §7.4; build-plan M5 task 4; 0049).
//   DRAFT → CONFIRMED when the credit check passes, else ON_CREDIT_HOLD with an SO_CREDIT approval on the excess
//   (Finance Manager, sales.order.credit_override) → CONFIRMED; a rejected hold returns to DRAFT.
//   CANCELLED from DRAFT / ON_CREDIT_HOLD / CONFIRMED while nothing is dispatched (dispatch moves: M7).
//   Price: an ACCEPTED quotation's line price (latest version, valid on the order date, same customer and currency)
//   or the approved price list price on the order date (catalog.priceOn); never typed. PKR prices within the MRP.
//   Credit check on confirm (dated today; one check at a time per customer):
//     exposure = open AR (GL, ACCOUNTS_RECEIVABLE of the customer) + unbilled confirmed orders + this order in PKR
//     (exports at fin.exchange_rates on the order date: rateOn); exposure ≤ credit limit → CONFIRMED.
//   Segregation (rule 9): whoever created or confirmed the order approves no step of its credit hold.
//   Release (owner 30-11-2026, 0050): the release screen shows the customer's other ON_CREDIT_HOLD orders and the
//   exposure if all were released (getCreditExposure); the release writes a RELEASE credit check with that figure.
// The DB re-checks all of it (sales.guard_sales_orders recomputes the exposure; sales.guard_sales_order_lines).
import { Decimal } from 'decimal.js';
import { sql } from 'drizzle-orm';
import {
  SalesOrderStatus,
  type CreateSalesOrderRequest,
  type CreditCheckDto,
  type CreditExposureDto,
  type Page,
  type SalesOrderDto,
  type SalesOrderLineDto,
  type SalesOrderListQuery,
  type UpdateSalesOrderRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { cancelApproval, latestApprovalIds, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { customerBalance } from '../../engines/posting';
import { checkMrp, priceOn } from '../masters/catalog.service';
import { rateOn } from '../finance/rates.service';
import { assertQualityAgreementsOf, assertSalesCustomer, assertSalesProducts, assertSalesUnit, priceListCodes, salesCustomers, salesProducts, uomCodes } from '../masters/sales-refs.service';
import * as repo from './sales.repo';
import { hasOpenDelivery } from './deliveries.repo';

export const SALES_ORDER_TABLE = 'sales.sales_orders';
/** Approval matrix doc type (seed DEFAULT_APPROVAL_RULES; architecture §3 "Sales order over credit limit"). */
export const SO_CREDIT_DOC_TYPE = 'SO_CREDIT';
/** Number series doc type, e.g. SO-2627-00001. */
export const SALES_ORDER_SERIES = 'SALES_ORDER';

export const SalesOrderMoves = defineTransitions<SalesOrderStatus>({
  entityTable: SALES_ORDER_TABLE,
  statuses: SalesOrderStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'sales.order.manage' },
    { from: 'DRAFT', to: 'CONFIRMED', permission: 'sales.order.manage' },
    { from: 'DRAFT', to: 'ON_CREDIT_HOLD', permission: 'sales.order.manage' },
    { from: 'ON_CREDIT_HOLD', to: 'CONFIRMED', permission: 'sales.order.credit_override' },
    { from: 'ON_CREDIT_HOLD', to: 'DRAFT', permission: 'sales.order.credit_override', reasonRequired: true },
    { from: 'DRAFT', to: 'CANCELLED', permission: 'sales.order.manage', reasonRequired: true },
    { from: 'ON_CREDIT_HOLD', to: 'CANCELLED', permission: 'sales.order.manage', reasonRequired: true },
    { from: 'CONFIRMED', to: 'PARTIALLY_DELIVERED', permission: 'fg.gatepass.approve' },
    { from: 'CONFIRMED', to: 'DELIVERED', permission: 'fg.gatepass.approve' },
    { from: 'PARTIALLY_DELIVERED', to: 'DELIVERED', permission: 'fg.gatepass.approve' },
    { from: 'CONFIRMED', to: 'CANCELLED', permission: 'sales.order.manage', reasonRequired: true },
  ],
});

const D = (v: string | Decimal) => new Decimal(v);
const fixed = (v: Decimal, dp: number) => v.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);

// ---------------------------------------------------------------- credit arithmetic (the DB CHECKs use the same rounding)

export interface CreditFigures {
  creditLimit: string;
  openAr: string;
  unbilledOrders: string;
  orderAmount: string;
  exposure: string;
  excess: string;
  result: 'PASS' | 'HOLD';
}

/** exposure = open AR + unbilled confirmed orders + this order; PASS while exposure ≤ limit. */
export function creditFigures(v: { creditLimit: string; openAr: string; unbilledOrders: string; orderAmount: string }): CreditFigures {
  const exposure = D(v.openAr).plus(v.unbilledOrders).plus(v.orderAmount);
  const excess = Decimal.max(0, exposure.minus(v.creditLimit));
  return {
    creditLimit: fixed(D(v.creditLimit), 2),
    openAr: fixed(D(v.openAr), 2),
    unbilledOrders: fixed(D(v.unbilledOrders), 2),
    orderAmount: fixed(D(v.orderAmount), 2),
    exposure: fixed(exposure, 2),
    excess: fixed(excess, 2),
    result: excess.isZero() ? 'PASS' : 'HOLD',
  };
}

/** The customer's other held orders on top of an exposure: what Finance would carry if all were released. */
export function allReleased(v: { creditLimit: string; exposure: string; otherHeld: { amountPkr: string }[] }) {
  const other = v.otherHeld.reduce((sum, o) => sum.plus(o.amountPkr), new Decimal(0));
  const all = D(v.exposure).plus(other);
  return {
    otherHeldAmount: fixed(other, 2),
    exposureAllReleased: fixed(all, 2),
    excessAllReleased: fixed(Decimal.max(0, all.minus(v.creditLimit)), 2),
  };
}

/** Today's figures for releasing a held order (its amount in PKR at its confirm rate) and the customer's other held orders. */
async function releaseFigures(q: Queryable, companyId: string, row: repo.SalesOrderRow) {
  const customer = await assertSalesCustomer(q, companyId, row.customerId);
  const figures = creditFigures({
    creditLimit: customer.creditLimit,
    openAr: await customerBalance(q, companyId, 'ACCOUNTS_RECEIVABLE', row.customerId),
    unbilledOrders: await repo.unbilledOrders(q, companyId, row.customerId, row.id),
    orderAmount: fixed(D(row.totalAmount).times(row.exchangeRate), 2),
  });
  const otherHeld = (await repo.heldOrders(q, companyId, row.customerId, row.id)).map((o) => ({
    id: o.id,
    docNo: o.doc_no,
    orderDate: o.order_date,
    currency: o.currency,
    totalAmount: o.total_amount,
    amountPkr: o.amount_pkr,
  }));
  return { figures, otherHeld, ...allReleased({ creditLimit: figures.creditLimit, exposure: figures.exposure, otherHeld }) };
}

// ---------------------------------------------------------------- reading

async function toDtos(q: Queryable, companyId: string, rows: repo.SalesOrderRow[]): Promise<SalesOrderDto[]> {
  const ids = rows.map((r) => r.id);
  const lines = await repo.salesOrderLinesOf(q, ids);
  const checks = await repo.latestCreditChecks(q, ids);
  const [customers, products, units, lists, names, approvals, quotes] = await Promise.all([
    salesCustomers(q, companyId, rows.map((r) => r.customerId)),
    salesProducts(q, companyId, lines.map((l) => l.itemId)),
    uomCodes(q, companyId, lines.map((l) => l.uomId)),
    priceListCodes(q, companyId, lines.flatMap((l) => (l.priceListId ? [l.priceListId] : []))),
    userNames(q, [...rows.map((r) => r.createdBy), ...[...checks.values()].map((c) => c.createdBy)]),
    latestApprovalIds(q, companyId, SALES_ORDER_TABLE, ids),
    repo.quotationDocNos(q, rows.flatMap((r) => (r.quotationId ? [r.quotationId] : []))),
  ]);
  return rows.map((r) => {
    const c = customers.get(r.customerId);
    const chk = checks.get(r.id);
    const creditCheck: CreditCheckDto | null = chk
      ? {
          id: chk.id,
          checkedOn: chk.checkedOn,
          creditLimit: chk.creditLimit,
          openAr: chk.openAr,
          unbilledOrders: chk.unbilledOrders,
          orderAmount: chk.orderAmount,
          exposure: chk.exposure,
          excess: chk.excess,
          result: chk.result,
          kind: chk.kind,
          otherHeldAmount: chk.otherHeldAmount,
          exposureAllReleased: chk.exposureAllReleased,
          checkedBy: chk.createdBy,
          checkedByName: names.get(chk.createdBy) ?? '',
        }
      : null;
    const myLines: SalesOrderLineDto[] = lines
      .filter((l) => l.orderId === r.id)
      .map((l) => ({
        id: l.id,
        lineNo: l.lineNo,
        itemId: l.itemId,
        itemCode: products.get(l.itemId)?.code ?? '',
        itemName: products.get(l.itemId)?.name ?? '',
        uomId: l.uomId,
        uomCode: units.get(l.uomId) ?? '',
        qty: l.qty,
        unitPrice: l.unitPrice,
        priceSource: l.priceSource,
        quotationLineId: l.quotationLineId,
        priceListId: l.priceListId,
        priceListCode: l.priceListId ? (lists.get(l.priceListId) ?? null) : null,
        lineAmount: l.lineAmount,
        dispatchedQty: l.dispatchedQty,
        notes: l.notes,
      }));
    return {
      id: r.id,
      docNo: r.docNo,
      customerId: r.customerId,
      customerCode: c?.code ?? '',
      customerName: c?.name ?? '',
      quotationId: r.quotationId,
      quotationDocNo: r.quotationId ? (quotes.get(r.quotationId) ?? null) : null,
      orderDate: r.orderDate,
      currency: r.currency,
      exchangeRate: r.exchangeRate,
      rateDate: r.rateDate,
      customerPoRef: r.customerPoRef,
      requestedDeliveryDate: r.requestedDeliveryDate,
      notes: r.notes,
      totalAmount: r.totalAmount,
      invoicedAmount: r.invoicedAmount,
      paidAmount: r.paidAmount,
      status: r.status,
      createdBy: r.createdBy,
      createdByName: names.get(r.createdBy) ?? '',
      createdAt: r.createdAt.toISOString(),
      confirmedBy: r.confirmedBy,
      confirmedAt: r.confirmedAt ? r.confirmedAt.toISOString() : null,
      approvalId: approvals.get(r.id) ?? null,
      creditCheck,
      lines: myLines,
    };
  });
}

export async function listSalesOrders(auth: AuthContext, query: SalesOrderListQuery): Promise<Page<SalesOrderDto>> {
  const { rows, total } = await repo.listSalesOrders(
    db,
    auth.companyId,
    { status: query.status, search: query.search, customerId: query.customerId },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { items: await toDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getSalesOrder(auth: AuthContext, id: string): Promise<SalesOrderDto> {
  const row = await repo.findSalesOrder(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Sales order not found');
  const [dto] = await toDtos(db, auth.companyId, [row]);
  if (!dto) throw new AppError('NOT_FOUND', 'Sales order not found');
  return dto;
}

/** The release screen of a held order: today's figures, the customer's other held orders, the exposure if all were released. */
export async function getCreditExposure(auth: AuthContext, id: string): Promise<CreditExposureDto> {
  const row = await repo.findSalesOrder(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Sales order not found');
  if (row.status !== 'ON_CREDIT_HOLD') {
    throw new AppError('INVALID_TRANSITION', `Sales order ${row.docNo} is ${row.status}, not on credit hold`, { status: row.status });
  }
  const r = await releaseFigures(db, auth.companyId, row);
  return {
    orderId: row.id,
    asOf: companyToday(),
    creditLimit: r.figures.creditLimit,
    openAr: r.figures.openAr,
    unbilledOrders: r.figures.unbilledOrders,
    orderAmount: r.figures.orderAmount,
    exposure: r.figures.exposure,
    excess: r.figures.excess,
    otherHeld: r.otherHeld,
    otherHeldAmount: r.otherHeldAmount,
    exposureAllReleased: r.exposureAllReleased,
    excessAllReleased: r.excessAllReleased,
  };
}

// ---------------------------------------------------------------- writing

type OrderInput = CreateSalesOrderRequest;

/** An ACCEPTED quotation of this customer, latest version, valid on `on`; its lines by id. */
async function orderableQuotation(q: Queryable, companyId: string, quotationId: string, customerId: string, on: string) {
  const quote = await repo.findQuotation(q, companyId, quotationId);
  if (!quote) throw new AppError('VALIDATION_FAILED', 'Quotation not found', { field: 'quotationId' });
  const newer = (await repo.revisionsOf(q, [quote.id])).get(quote.id);
  const label = `Quotation ${quote.docNo} v${quote.version}`;
  if (quote.customerId !== customerId) throw new AppError('QUOTATION_NOT_ORDERABLE', `${label} is for another customer`, { quotationId });
  if (quote.status !== 'ACCEPTED') throw new AppError('QUOTATION_NOT_ORDERABLE', `${label} is ${quote.status}; only an ACCEPTED quotation is ordered`, { quotationId });
  if (newer) throw new AppError('QUOTATION_NOT_ORDERABLE', `${label} has a newer version`, { quotationId, supersededById: newer });
  if (on < quote.quotationDate || on > quote.validUntil) {
    throw new AppError('QUOTATION_NOT_ORDERABLE', `${label} was valid until ${quote.validUntil}`, { quotationId, validUntil: quote.validUntil });
  }
  const lines = new Map((await repo.quotationLinesOf(q, [quote.id])).map((l) => [l.id, l]));
  return { quote, lines };
}

/** Header and lines checked and priced on `today`; ready to write. */
async function prepare(q: Queryable, auth: AuthContext, input: OrderInput) {
  const today = companyToday();
  if (input.requestedDeliveryDate && input.requestedDeliveryDate < today) {
    throw new AppError('VALIDATION_FAILED', 'The requested delivery date cannot be before today', { field: 'requestedDeliveryDate' });
  }
  await assertSalesCustomer(q, auth.companyId, input.customerId);
  const products = await assertSalesProducts(q, auth.companyId, input.customerId, input.lines.map((l) => l.itemId), today);
  const fromQuote = input.quotationId ? await orderableQuotation(q, auth.companyId, input.quotationId, input.customerId, today) : null;
  const currency = fromQuote ? fromQuote.quote.currency : input.currency;
  if (fromQuote && input.currency !== currency) {
    throw new AppError('VALIDATION_FAILED', `The order takes the quotation's currency (${currency})`, { field: 'currency' });
  }
  const rows: repo.SalesOrderLineValues[] = [];
  for (const [i, l] of input.lines.entries()) {
    const product = products.get(l.itemId);
    if (!product) throw new AppError('VALIDATION_FAILED', 'The item is not a product', { field: `lines.${i}.itemId` });
    await assertSalesUnit(q, auth.companyId, product, l.uomId);
    let price: Pick<repo.SalesOrderLineValues, 'unitPrice' | 'priceSource' | 'quotationLineId' | 'priceListId'>;
    if (fromQuote) {
      const ql = l.quotationLineId ? fromQuote.lines.get(l.quotationLineId) : undefined;
      if (!ql || ql.itemId !== l.itemId || ql.uomId !== l.uomId) {
        throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: name the quotation line with this product and unit`, { field: `lines.${i}.quotationLineId` });
      }
      price = { unitPrice: ql.unitPrice, priceSource: 'QUOTATION', quotationLineId: ql.id, priceListId: null };
    } else {
      if (l.quotationLineId) throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: a quotation line needs the quotation`, { field: `lines.${i}.quotationLineId` });
      const p = await priceOn(q, auth, { customerId: input.customerId, itemId: l.itemId, uomId: l.uomId, currency, on: today });
      price = { unitPrice: fixed(D(p.unitPrice), 6), priceSource: 'PRICE_LIST', quotationLineId: null, priceListId: p.priceListId };
    }
    await checkMrp(q, { itemId: l.itemId, uomId: l.uomId, currency, unitPrice: price.unitPrice, from: today, to: today });
    const qty = fixed(D(l.qty), 4);
    rows.push({ lineNo: i + 1, itemId: l.itemId, uomId: l.uomId, qty, ...price, lineAmount: fixed(D(qty).times(price.unitPrice), 2), notes: l.notes?.trim() || null });
  }
  const values: repo.SalesOrderHeaderValues = {
    customerId: input.customerId,
    quotationId: fromQuote ? fromQuote.quote.id : null,
    orderDate: today,
    currency,
    customerPoRef: input.customerPoRef?.trim() || null,
    requestedDeliveryDate: input.requestedDeliveryDate ?? null,
    notes: input.notes?.trim() || null,
    totalAmount: fixed(rows.reduce((s, l) => s.plus(l.lineAmount), D('0')), 2),
  };
  return { values, rows };
}

async function lockOrder(tx: Tx, companyId: string, id: string): Promise<repo.SalesOrderRow> {
  const row = await repo.findSalesOrder(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Sales order not found');
  return row;
}

function assertStatus(row: repo.SalesOrderRow, ...allowed: SalesOrderStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(row.status === 'DRAFT' ? 'INVALID_TRANSITION' : 'RECORD_LOCKED', `Sales order ${row.docNo} is ${row.status}`, { status: row.status });
  }
}

export async function createSalesOrder(auth: AuthContext, input: CreateSalesOrderRequest): Promise<SalesOrderDto> {
  const id = await withTransaction(txContext(auth, 'create sales order'), async (tx) => {
    const { values, rows } = await prepare(tx, auth, input);
    const docNo = await nextDocNo(tx, SALES_ORDER_SERIES, values.orderDate);
    const newId = await repo.insertSalesOrder(tx, { ...values, docNo });
    await recordInitialStatus(tx, SalesOrderMoves, { entityId: newId, to: 'DRAFT', actor: auth });
    await repo.replaceSalesOrderLines(tx, newId, rows);
    return newId;
  });
  return getSalesOrder(auth, id);
}

/** Replace a DRAFT (re-priced on today). */
export async function updateSalesOrder(auth: AuthContext, id: string, input: UpdateSalesOrderRequest): Promise<SalesOrderDto> {
  await withTransaction(txContext(auth, 'edit sales order'), async (tx) => {
    const row = await lockOrder(tx, auth.companyId, id);
    if (row.status !== 'DRAFT') throw new AppError('RECORD_LOCKED', `Sales order ${row.docNo} is ${row.status}`, { status: row.status });
    const { values, rows } = await prepare(tx, auth, input);
    await repo.updateSalesOrderHeader(tx, id, values);
    await repo.replaceSalesOrderLines(tx, id, rows);
  });
  return getSalesOrder(auth, id);
}

/**
 * Confirm: dated today, every line re-priced, then the credit check. Within the limit → CONFIRMED; over it →
 * ON_CREDIT_HOLD with an SO_CREDIT approval on the excess (Finance Manager). The check is kept either way.
 */
export async function confirmSalesOrder(auth: AuthContext, id: string): Promise<SalesOrderDto> {
  await withTransaction(txContext(auth, 'confirm sales order'), async (tx) => {
    const row = await lockOrder(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT');
    await repo.lockCustomerCredit(tx, row.customerId);
    const current = await repo.salesOrderLinesOf(tx, [id]);
    if (current.length === 0) throw new AppError('VALIDATION_FAILED', 'Add at least one line before confirming the order');
    const { values, rows } = await prepare(tx, auth, {
      customerId: row.customerId,
      quotationId: row.quotationId,
      currency: row.currency,
      customerPoRef: row.customerPoRef,
      requestedDeliveryDate: row.requestedDeliveryDate,
      notes: row.notes,
      lines: current.map((l) => ({ itemId: l.itemId, uomId: l.uomId, qty: l.qty, quotationLineId: l.quotationLineId, notes: l.notes })),
    });
    await repo.updateSalesOrderHeader(tx, id, values);
    await repo.replaceSalesOrderLines(tx, id, rows);

    const customer = await assertSalesCustomer(tx, auth.companyId, row.customerId);
    const rate = await rateOn(tx, auth.companyId, values.currency, values.orderDate);
    const exchangeRate = fixed(D(rate.rate), 6);
    const figures = creditFigures({
      creditLimit: customer.creditLimit,
      openAr: await customerBalance(tx, auth.companyId, 'ACCOUNTS_RECEIVABLE', row.customerId),
      unbilledOrders: await repo.unbilledOrders(tx, auth.companyId, row.customerId, id),
      orderAmount: fixed(D(values.totalAmount).times(exchangeRate), 2),
    });
    const otherHeld = (await repo.heldOrders(tx, auth.companyId, row.customerId, id)).map((o) => ({ amountPkr: o.amount_pkr }));
    const all = allReleased({ creditLimit: figures.creditLimit, exposure: figures.exposure, otherHeld });
    await repo.insertCreditCheck(tx, {
      orderId: id,
      checkedOn: values.orderDate,
      kind: 'CONFIRM',
      ...figures,
      otherHeldAmount: all.otherHeldAmount,
      exposureAllReleased: all.exposureAllReleased,
    });
    const confirmation = {
      confirmed_by: auth.userId,
      confirmed_at: new Date().toISOString(),
      exchange_rate: exchangeRate,
      rate_date: rate.rateDate,
    };
    if (figures.result === 'PASS') {
      await transition(tx, SalesOrderMoves, { entityId: id, to: 'CONFIRMED', actor: auth, alsoSet: confirmation });
      return;
    }
    await transition(tx, SalesOrderMoves, {
      entityId: id,
      to: 'ON_CREDIT_HOLD',
      actor: auth,
      alsoSet: confirmation,
      reason: `Credit limit ${figures.creditLimit} exceeded by ${figures.excess}`,
    });
    await startApproval(tx, auth, {
      docType: SO_CREDIT_DOC_TYPE,
      docTable: SALES_ORDER_TABLE,
      docId: id,
      docNo: row.docNo,
      value: { measure: 'AMOUNT_PKR', amount: figures.excess },
    });
  });
  return getSalesOrder(auth, id);
}

registerApprovalHandler(SO_CREDIT_DOC_TYPE, {
  // Rule 9: whoever created or confirmed the order approves no step (the engine already refuses the requester).
  async assertMayApprove(tx, approval, actor) {
    const row = await lockOrder(tx, actor.companyId, approval.docId);
    if (actor.userId === row.createdBy || actor.userId === row.confirmedBy) {
      throw new AppError('SEGREGATION_OF_DUTIES', 'Whoever created or confirmed a sales order cannot release its credit hold', { orderId: row.id });
    }
  },
  async onApproved(tx, approval, actor) {
    const row = await lockOrder(tx, actor.companyId, approval.docId);
    assertStatus(row, 'ON_CREDIT_HOLD');
    // Owner 30-11-2026 (0050): the release is kept as a RELEASE check with today's figures, the customer's other held
    // orders and the exposure if all were released.
    await repo.lockCustomerCredit(tx, row.customerId);
    await assertQualityAgreementsOf(tx, actor.companyId, (await repo.salesOrderLinesOf(tx, [row.id])).map((l) => l.itemId), row.orderDate);
    const r = await releaseFigures(tx, actor.companyId, row);
    await repo.insertCreditCheck(tx, {
      orderId: row.id,
      checkedOn: companyToday(),
      kind: 'RELEASE',
      ...r.figures,
      otherHeldAmount: r.otherHeldAmount,
      exposureAllReleased: r.exposureAllReleased,
    });
    await transition(tx, SalesOrderMoves, {
      entityId: row.id,
      to: 'CONFIRMED',
      actor,
      reason: `Credit hold released by the Finance Manager (exposure ${r.figures.exposure}; ${r.exposureAllReleased} if all ${r.otherHeld.length + 1} held orders were released)`,
    });
  },
  async onRejected(tx, approval, actor, reason) {
    const row = await lockOrder(tx, actor.companyId, approval.docId);
    assertStatus(row, 'ON_CREDIT_HOLD');
    await transition(tx, SalesOrderMoves, { entityId: row.id, to: 'DRAFT', actor, reason });
  },
});

/** DRAFT / ON_CREDIT_HOLD / CONFIRMED → CANCELLED while nothing is dispatched; a waiting credit approval is withdrawn. */
export async function cancelSalesOrder(auth: AuthContext, id: string, reason: string): Promise<SalesOrderDto> {
  await withTransaction(txContext(auth, `cancel sales order: ${reason}`), async (tx) => {
    const row = await lockOrder(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT', 'ON_CREDIT_HOLD', 'CONFIRMED');
    const lines = await repo.salesOrderLinesOf(tx, [id]);
    if (lines.some((l) => !D(l.dispatchedQty).isZero())) {
      throw new AppError('INVALID_TRANSITION', `Sales order ${row.docNo} has dispatches and cannot be cancelled`);
    }
    if (await hasOpenDelivery(tx, id)) {
      throw new AppError('INVALID_TRANSITION', 'Cancel the open delivery orders before cancelling this sales order');
    }
    if (row.status === 'ON_CREDIT_HOLD') await cancelApproval(tx, auth, SALES_ORDER_TABLE, id, reason);
    await transition(tx, SalesOrderMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
  });
  return getSalesOrder(auth, id);
}

/**
 * For planning (0107): the open quantity (ordered − dispatched, in the line's unit) of every line of a CONFIRMED or
 * PARTIALLY_DELIVERED sales order due on or before `to`; due = the requested delivery date, else the order date.
 */
export async function openOrderDemand(q: Queryable, companyId: string, to: string) {
  const { rows } = await q.execute<{ lineId: string; docNo: string; customerId: string; itemId: string; uomId: string; openQty: string; due: string }>(sql`
    SELECT l.id::text AS "lineId", o.doc_no AS "docNo", o.customer_id::text AS "customerId", l.item_id::text AS "itemId",
           l.uom_id::text AS "uomId", (l.qty - l.dispatched_qty)::numeric(18,4)::text AS "openQty",
           coalesce(o.requested_delivery_date, o.order_date)::text AS due
      FROM sales.sales_order_lines l JOIN sales.sales_orders o ON o.id = l.order_id
     WHERE o.company_id = ${companyId} AND o.status IN ('CONFIRMED', 'PARTIALLY_DELIVERED') AND l.qty > l.dispatched_qty
       AND coalesce(o.requested_delivery_date, o.order_date) <= ${to}::date
     ORDER BY due, l.id`);
  return rows;
}
