// Quotations (architecture §3 "Quotation discount", §4 "Quotation", §7.4; build-plan M5 task 3; 0047).
//   DRAFT → PENDING_APPROVAL (submit: dated today, every line re-priced; QUOTATION_DISCOUNT approval on the largest
//   line discount) → APPROVED → SENT → ACCEPTED; LOST from APPROVED / SENT; a rejection returns it to DRAFT.
//   Cost sheet per line, per 1,000 of the line's unit: RM, PM, conversion, overhead, margin → sheet price.
//   Discount = (reference − quoted) / reference × 100, reference = the approved list price on the quotation date
//   (catalog.priceOn: customer list, then general), else the sheet price.
//   Every PKR quoted price is within the MRP on every day from the quotation date to valid-until (catalog.checkMrp).
//   Approved = locked; a change is a new version (revise), which starts DRAFT; the replaced version moves no more.
//   Segregation (rule 9): whoever created or submitted a quotation approves no step (SEGREGATION_OF_DUTIES).
//   0048: RM / PM may come from the formula (engines/costing; source FORMULA_COST, else MANUAL; the computed value
//   is stored either way); a line below its cost sheet adds the QUOTATION_BELOW_COST step (Finance Manager).
// The DB re-checks all of it (sales.guard_quotations, sales.guard_quotation_lines, line CHECKs).
import { Decimal } from 'decimal.js';
import {
  QuotationStatus,
  type CostSheet,
  type CreateQuotationRequest,
  type FormulaCostDto,
  type FormulaCostQuery,
  type Page,
  type QuotationDto,
  type QuotationLineDto,
  type QuotationListQuery,
  type UpdateQuotationRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { latestApprovalIds, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { checkMrp, priceOn, type MrpCheck } from '../masters/catalog.service';
import { formulaCostPer1000 } from '../../engines/costing';
import {
  assertSalesCustomer,
  assertQualityAgreementsOf,
  assertSalesProducts,
  assertSalesUnit,
  priceListCodes,
  salesCustomers,
  salesProducts,
  uomCodes,
} from '../masters/sales-refs.service';
import * as repo from './sales.repo';
import { markEnquiryConverted, validateEnquiryQuotation } from './enquiries.service';

export const QUOTATION_TABLE = 'sales.quotations';
/** Approval matrix doc type (seed DEFAULT_APPROVAL_RULES; architecture §3 "Quotation discount"). */
export const QUOTATION_APPROVAL_DOC_TYPE = 'QUOTATION_DISCOUNT';
/** Rule set added to that approval when a line is below its cost sheet (Finance Manager; 0048, seed). */
export const QUOTATION_BELOW_COST_RULES = 'QUOTATION_BELOW_COST';
/** Number series doc type, e.g. QT-2627-00001; every version keeps the number. */
export const QUOTATION_SERIES = 'QUOTATION';
/** A quotation is valid at most this long (agent default, PENDING OWNER). */
export const MAX_VALIDITY_DAYS = 365;

export const QuotationMoves = defineTransitions<QuotationStatus>({
  entityTable: QUOTATION_TABLE,
  statuses: QuotationStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: 'sales.quotation.manage' },
    { from: 'DRAFT', to: 'PENDING_APPROVAL', permission: 'sales.quotation.manage' },
    { from: 'PENDING_APPROVAL', to: 'APPROVED', permission: 'sales.quotation.approve' },
    { from: 'PENDING_APPROVAL', to: 'DRAFT', permission: 'sales.quotation.approve', reasonRequired: true },
    { from: 'APPROVED', to: 'SENT', permission: 'sales.quotation.manage' },
    { from: 'SENT', to: 'ACCEPTED', permission: 'sales.quotation.manage' },
    { from: 'APPROVED', to: 'LOST', permission: 'sales.quotation.manage', reasonRequired: true },
    { from: 'SENT', to: 'LOST', permission: 'sales.quotation.manage', reasonRequired: true },
  ],
});

// ---------------------------------------------------------------- arithmetic (the DB CHECKs use the same rounding)

const D = (v: string | Decimal) => new Decimal(v);
const fixed = (v: Decimal, dp: number) => v.toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);

export interface LinePricing {
  costPer1000: string;
  sheetPer1000: string;
  sheetPrice: string;
  referencePrice: string;
  discountPercent: string;
  lineAmount: string;
  belowCost: boolean;
}

/** The cost-sheet figures of a line: sheet price, discount against the reference price, amount. */
export function priceLine(
  sheet: Pick<CostSheet, 'rmCost' | 'pmCost' | 'conversionCost' | 'overheadCost' | 'margin'>,
  qty: string,
  unitPrice: string,
  listPrice: string | null,
): LinePricing {
  const cost = D(sheet.rmCost).plus(sheet.pmCost).plus(sheet.conversionCost).plus(sheet.overheadCost);
  const sheetPer1000 = cost.plus(sheet.margin);
  const sheetPrice = fixed(sheetPer1000.div(1000), 6);
  const reference = D(listPrice ?? sheetPrice);
  if (reference.lte(0)) throw new AppError('VALIDATION_FAILED', 'Fill in the cost sheet: the sheet price is zero', { field: 'costSheet' });
  const discount = Decimal.max(0, reference.minus(unitPrice).div(reference).times(100));
  return {
    costPer1000: fixed(cost, 2),
    sheetPer1000: fixed(sheetPer1000, 2),
    sheetPrice,
    referencePrice: fixed(reference, 6),
    discountPercent: fixed(discount, 4),
    lineAmount: fixed(D(qty).times(unitPrice), 2),
    belowCost: D(unitPrice).lt(cost.div(1000)),
  };
}

// ---------------------------------------------------------------- reading

function sheetOf(l: repo.QuotationLineRow): CostSheet {
  return {
    rmCost: l.rmCost,
    pmCost: l.pmCost,
    conversionCost: l.conversionCost,
    overheadCost: l.overheadCost,
    margin: l.margin,
    rmSource: l.rmCostSource,
    pmSource: l.pmCostSource,
  };
}

/** For display: the MRP ceiling and warning of a line over the quotation's days, never throwing. */
async function lineMrp(q: Queryable, quote: repo.QuotationRow, l: repo.QuotationLineRow): Promise<MrpCheck> {
  try {
    return await checkMrp(q, { itemId: l.itemId, uomId: l.uomId, currency: quote.currency, unitPrice: '0', from: quote.quotationDate, to: quote.validUntil });
  } catch (err) {
    if (err instanceof AppError && err.code === 'MRP_UNIT_NOT_CONVERTIBLE') return { ceiling: null, warning: 'MRP_UNIT_NOT_CONVERTIBLE' };
    throw err;
  }
}

async function toDtos(q: Queryable, companyId: string, rows: repo.QuotationRow[]): Promise<QuotationDto[]> {
  const ids = rows.map((r) => r.id);
  const lines = await repo.quotationLinesOf(q, ids);
  const [customers, products, units, lists, names, approvals, revisions] = await Promise.all([
    salesCustomers(q, companyId, rows.map((r) => r.customerId)),
    salesProducts(q, companyId, lines.map((l) => l.itemId)),
    uomCodes(q, companyId, lines.map((l) => l.uomId)),
    priceListCodes(q, companyId, lines.flatMap((l) => (l.priceListId ? [l.priceListId] : []))),
    userNames(q, rows.map((r) => r.createdBy)),
    latestApprovalIds(q, companyId, QUOTATION_TABLE, ids),
    repo.revisionsOf(q, ids),
  ]);
  const out: QuotationDto[] = [];
  for (const r of rows) {
    const c = customers.get(r.customerId);
    const myLines: QuotationLineDto[] = [];
    for (const l of lines.filter((x) => x.quotationId === r.id)) {
      const p = products.get(l.itemId);
      const sheet = sheetOf(l);
      const pricing = priceLine(sheet, l.qty, l.unitPrice, l.listPrice);
      const mrp = await lineMrp(q, r, l);
      myLines.push({
        id: l.id,
        lineNo: l.lineNo,
        itemId: l.itemId,
        itemCode: p?.code ?? '',
        itemName: p?.name ?? '',
        uomId: l.uomId,
        uomCode: units.get(l.uomId) ?? '',
        qty: l.qty,
        costSheet: sheet,
        costPer1000: pricing.costPer1000,
        sheetPer1000: pricing.sheetPer1000,
        sheetPrice: l.sheetPrice,
        listPrice: l.listPrice,
        priceListId: l.priceListId,
        priceListCode: l.priceListId ? (lists.get(l.priceListId) ?? null) : null,
        referencePrice: l.referencePrice,
        unitPrice: l.unitPrice,
        pricePer1000: l.pricePer1000,
        discountPercent: l.discountPercent,
        lineAmount: l.lineAmount,
        belowCost: pricing.belowCost,
        rmFormulaCost: l.rmFormulaCost,
        pmFormulaCost: l.pmFormulaCost,
        formulaId: l.formulaId,
        costGaps: l.costGaps,
        mrp: mrp.ceiling,
        mrpWarning: mrp.warning,
        notes: l.notes,
      });
    }
    out.push({
      id: r.id,
      docNo: r.docNo,
      version: r.version,
      supersedesId: r.supersedesId,
      supersededById: revisions.get(r.id) ?? null,
      revisionReason: r.revisionReason,
      customerId: r.customerId,
      customerCode: c?.code ?? '',
      customerName: c?.name ?? '',
      quotationDate: r.quotationDate,
      validUntil: r.validUntil,
      currency: r.currency,
      notes: r.notes,
      totalAmount: r.totalAmount,
      maxDiscountPercent: r.maxDiscountPercent,
      belowCost: myLines.some((l) => l.belowCost),
      status: r.status,
      createdBy: r.createdBy,
      createdByName: names.get(r.createdBy) ?? '',
      createdAt: r.createdAt.toISOString(),
      submittedBy: r.submittedBy,
      submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
      approvalId: approvals.get(r.id) ?? null,
      lines: myLines,
    });
  }
  return out;
}

export async function listQuotations(auth: AuthContext, query: QuotationListQuery): Promise<Page<QuotationDto>> {
  const { rows, total } = await repo.listQuotations(
    db,
    auth.companyId,
    { status: query.status, search: query.search, customerId: query.customerId, latestOnly: query.latestOnly },
    { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
  );
  return { items: await toDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getQuotation(auth: AuthContext, id: string): Promise<QuotationDto> {
  const row = await repo.findQuotation(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Quotation not found');
  const [dto] = await toDtos(db, auth.companyId, [row]);
  if (!dto) throw new AppError('NOT_FOUND', 'Quotation not found');
  return dto;
}

// ---------------------------------------------------------------- writing

interface LineInput {
  itemId: string;
  uomId: string;
  qty: string;
  /** Own products: price per unit. Toll products: pricePer1000 instead (owner 03-12, 0070). */
  unitPrice?: string | undefined;
  pricePer1000?: string | null | undefined;
  costSheet: CostSheet;
  notes?: string | null;
}
interface HeaderInput {
  customerId: string;
  validUntil: string;
  currency: string;
  notes?: string | null;
}

/** The approved list price on the day, or null when no list prices the item (PRICE_NOT_FOUND). */
async function listPriceOn(q: Queryable, auth: AuthContext, v: { customerId: string; itemId: string; uomId: string; currency: string; on: string }) {
  try {
    const p = await priceOn(q, auth, v);
    return { listPrice: p.unitPrice, priceListId: p.priceListId };
  } catch (err) {
    if (err instanceof AppError && err.code === 'PRICE_NOT_FOUND') return { listPrice: null, priceListId: null };
    throw err;
  }
}

/** Header and lines checked and priced on `today`; ready to write. */
async function prepare(q: Queryable, auth: AuthContext, header: HeaderInput, lines: LineInput[]) {
  const today = companyToday();
  if (header.validUntil < today) throw new AppError('VALIDATION_FAILED', 'Valid until cannot be before today', { field: 'validUntil' });
  const latest = new Date(`${today}T00:00:00Z`);
  latest.setUTCDate(latest.getUTCDate() + MAX_VALIDITY_DAYS);
  if (header.validUntil > latest.toISOString().slice(0, 10)) {
    throw new AppError('VALIDATION_FAILED', `A quotation is valid for at most ${MAX_VALIDITY_DAYS} days`, { field: 'validUntil' });
  }
  await assertSalesCustomer(q, auth.companyId, header.customerId);
  const products = await assertSalesProducts(q, auth.companyId, header.customerId, lines.map((l) => l.itemId), today);
  const rows: repo.QuotationLineValues[] = [];
  let belowCost = false;
  for (const [i, l] of lines.entries()) {
    const product = products.get(l.itemId);
    if (!product) throw new AppError('VALIDATION_FAILED', 'The item is not a product', { field: `lines.${i}.itemId` });
    await assertSalesUnit(q, auth.companyId, product, l.uomId);
    // Owner 03-12-2026 (0070): a toll product is quoted per 1,000 units; its unit price is that ÷ 1000.
    const isToll = product.customerId !== null;
    const per1000 = l.pricePer1000 ?? null;
    if (isToll && per1000 === null) {
      throw new AppError('TOLL_PRICE_PER_1000_REQUIRED', `Line ${i + 1}: ${product.code} is a toll product; quote its price per 1,000 units`, { field: `lines.${i}.pricePer1000` });
    }
    if (!isToll && per1000 !== null) {
      throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: only toll products are quoted per 1,000; give the unit price`, { field: `lines.${i}.unitPrice` });
    }
    if (per1000 === null && l.unitPrice === undefined) {
      throw new AppError('VALIDATION_FAILED', `Line ${i + 1}: give the unit price`, { field: `lines.${i}.unitPrice` });
    }
    const pricePer1000 = per1000 === null ? null : fixed(D(per1000), 3);
    const unitPrice = pricePer1000 === null ? fixed(D(l.unitPrice!), 6) : fixed(D(pricePer1000).div(1000), 6);
    await checkMrp(q, { itemId: l.itemId, uomId: l.uomId, currency: header.currency, unitPrice, from: today, to: header.validUntil });
    const { listPrice, priceListId } = await listPriceOn(q, auth, { customerId: header.customerId, itemId: l.itemId, uomId: l.uomId, currency: header.currency, on: today });
    // RM / PM from the formula (FORMULA_COST) or as sent (MANUAL); the computed value is kept either way (0048).
    const formula = await formulaCostPer1000(q, auth.companyId, { itemId: l.itemId, uomId: l.uomId, currency: header.currency, on: today });
    const fromFormula = (bucket: 'rm' | 'pm'): string => {
      const computed = bucket === 'rm' ? formula.rmCost : formula.pmCost;
      if (computed === null) {
        throw new AppError(
          'FORMULA_COST_UNAVAILABLE',
          `Line ${i + 1}: the ${bucket.toUpperCase()} cost cannot be computed from the formula; enter it by hand`,
          { field: `lines.${i}.costSheet.${bucket}Cost`, gaps: formula.gaps.filter((g) => !g.bucket || g.bucket === bucket.toUpperCase()) },
        );
      }
      return computed;
    };
    const rmSource = l.costSheet.rmSource ?? 'MANUAL';
    const pmSource = l.costSheet.pmSource ?? 'MANUAL';
    const sheet: CostSheet = {
      rmCost: rmSource === 'FORMULA_COST' ? fromFormula('rm') : fixed(D(l.costSheet.rmCost), 2),
      pmCost: pmSource === 'FORMULA_COST' ? fromFormula('pm') : fixed(D(l.costSheet.pmCost), 2),
      conversionCost: fixed(D(l.costSheet.conversionCost), 2),
      overheadCost: fixed(D(l.costSheet.overheadCost), 2),
      margin: fixed(D(l.costSheet.margin), 2),
      rmSource,
      pmSource,
    };
    const pricing = priceLine(sheet, l.qty, unitPrice, listPrice);
    if (pricing.belowCost) belowCost = true;
    rows.push({
      lineNo: i + 1,
      itemId: l.itemId,
      uomId: l.uomId,
      qty: fixed(D(l.qty), 4),
      rmCost: sheet.rmCost,
      pmCost: sheet.pmCost,
      conversionCost: sheet.conversionCost,
      overheadCost: sheet.overheadCost,
      margin: sheet.margin,
      rmCostSource: rmSource,
      rmFormulaCost: formula.rmCost,
      pmCostSource: pmSource,
      pmFormulaCost: formula.pmCost,
      formulaId: formula.formulaId,
      costGaps: formula.gaps,
      sheetPrice: pricing.sheetPrice,
      priceListId,
      listPrice,
      referencePrice: pricing.referencePrice,
      unitPrice,
      pricePer1000,
      discountPercent: pricing.discountPercent,
      lineAmount: pricing.lineAmount,
      notes: l.notes?.trim() || null,
    });
  }
  const total = rows.reduce((s, l) => s.plus(l.lineAmount), D('0'));
  const maxDiscount = rows.reduce((m, l) => Decimal.max(m, l.discountPercent), D('0'));
  const values: repo.QuotationHeaderValues = {
    customerId: header.customerId,
    quotationDate: today,
    validUntil: header.validUntil,
    currency: header.currency,
    notes: header.notes?.trim() || null,
    totalAmount: fixed(total, 2),
    maxDiscountPercent: fixed(maxDiscount, 4),
  };
  return { values, rows, belowCost };
}

async function lockQuotation(tx: Tx, companyId: string, id: string): Promise<repo.QuotationRow> {
  const row = await repo.findQuotation(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Quotation not found');
  return row;
}

/** A version that has a newer version moves no more. */
async function assertLatest(q: Queryable, row: repo.QuotationRow): Promise<void> {
  const newer = (await repo.revisionsOf(q, [row.id])).get(row.id);
  if (newer) {
    throw new AppError('QUOTATION_SUPERSEDED', `Quotation ${row.docNo} v${row.version} has a newer version`, { supersededById: newer });
  }
}

function assertStatus(row: repo.QuotationRow, ...allowed: QuotationStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(row.status === 'DRAFT' ? 'INVALID_TRANSITION' : 'RECORD_LOCKED', `Quotation ${row.docNo} v${row.version} is ${row.status}`, {
      status: row.status,
    });
  }
}

function assertValid(row: { docNo: string; validUntil: string }): void {
  const today = companyToday();
  if (row.validUntil < today) {
    throw new AppError('QUOTATION_EXPIRED', `Quotation ${row.docNo} was valid until ${row.validUntil}`, { validUntil: row.validUntil, today });
  }
}

export async function createQuotation(auth: AuthContext, input: CreateQuotationRequest): Promise<QuotationDto> {
  const { lines, enquiryId, ...header } = input;
  const id = await withTransaction(txContext(auth, 'create quotation'), async (tx) => {
    if (enquiryId) await validateEnquiryQuotation(tx, auth, enquiryId, input);
    const { values, rows } = await prepare(tx, auth, header, lines);
    const docNo = await nextDocNo(tx, QUOTATION_SERIES, values.quotationDate);
    const newId = await repo.insertQuotation(tx, { ...values, docNo, version: 1, supersedesId: null, revisionReason: null });
    await recordInitialStatus(tx, QuotationMoves, { entityId: newId, to: 'DRAFT', actor: auth });
    await repo.replaceQuotationLines(tx, newId, rows);
    if (enquiryId) await markEnquiryConverted(tx, auth, enquiryId, newId);
    return newId;
  });
  return getQuotation(auth, id);
}

/** Replace a DRAFT (re-priced on today). A new version keeps its customer and currency. */
export async function updateQuotation(auth: AuthContext, id: string, input: UpdateQuotationRequest): Promise<QuotationDto> {
  const { lines, ...header } = input;
  await withTransaction(txContext(auth, 'edit quotation'), async (tx) => {
    const row = await lockQuotation(tx, auth.companyId, id);
    if (row.status !== 'DRAFT') {
      throw new AppError('RECORD_LOCKED', `Quotation ${row.docNo} v${row.version} is ${row.status}; revise it for a new version`, { status: row.status });
    }
    if (row.supersedesId && (header.customerId !== row.customerId || header.currency !== row.currency)) {
      throw new AppError('VALIDATION_FAILED', 'A new version keeps the customer and currency of the quotation', { field: 'customerId' });
    }
    const { values, rows } = await prepare(tx, auth, header, lines);
    await repo.updateQuotationHeader(tx, id, values);
    await repo.replaceQuotationLines(tx, id, rows);
  });
  return getQuotation(auth, id);
}

/** Submit: dated today, every line re-priced (list price, MRP), then the QUOTATION_DISCOUNT approval on the largest discount. */
export async function submitQuotation(auth: AuthContext, id: string): Promise<QuotationDto> {
  await withTransaction(txContext(auth, 'submit quotation'), async (tx) => {
    const row = await lockQuotation(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT');
    const current = await repo.quotationLinesOf(tx, [id]);
    if (current.length === 0) throw new AppError('VALIDATION_FAILED', 'Add at least one line before submitting the quotation');
    const { values, rows, belowCost } = await prepare(
      tx,
      auth,
      { customerId: row.customerId, validUntil: row.validUntil, currency: row.currency, notes: row.notes },
      current.map((l) => ({ itemId: l.itemId, uomId: l.uomId, qty: l.qty, ...(l.pricePer1000 === null ? { unitPrice: l.unitPrice } : { pricePer1000: l.pricePer1000 }), costSheet: sheetOf(l), notes: l.notes })),
    );
    await repo.updateQuotationHeader(tx, id, values);
    await repo.replaceQuotationLines(tx, id, rows);
    await transition(tx, QuotationMoves, {
      entityId: id,
      to: 'PENDING_APPROVAL',
      actor: auth,
      alsoSet: { submitted_by: auth.userId, submitted_at: new Date().toISOString() },
    });
    await startApproval(tx, auth, {
      docType: QUOTATION_APPROVAL_DOC_TYPE,
      docTable: QUOTATION_TABLE,
      docId: id,
      docNo: row.version > 1 ? `${row.docNo} v${row.version}` : row.docNo,
      value: { measure: 'PERCENT', percent: values.maxDiscountPercent },
      // A line below its cost sheet: the Finance Manager approves too, whatever the discount band (0048).
      addRulesOf: belowCost ? [QUOTATION_BELOW_COST_RULES] : [],
    });
  });
  return getQuotation(auth, id);
}

/** Every PKR line still within the MRP over the quotation's days (an MRP recorded while it waited). */
async function assertWithinMrp(q: Queryable, row: repo.QuotationRow): Promise<void> {
  for (const l of await repo.quotationLinesOf(q, [row.id])) {
    await checkMrp(q, { itemId: l.itemId, uomId: l.uomId, currency: row.currency, unitPrice: l.unitPrice, from: row.quotationDate, to: row.validUntil });
  }
}

registerApprovalHandler(QUOTATION_APPROVAL_DOC_TYPE, {
  // Rule 9: whoever created or submitted the quotation approves no step (the engine already refuses the submitter).
  async assertMayApprove(tx, approval, actor) {
    const row = await lockQuotation(tx, actor.companyId, approval.docId);
    if (actor.userId === row.createdBy || actor.userId === row.submittedBy) {
      throw new AppError('SEGREGATION_OF_DUTIES', 'Whoever created or submitted a quotation cannot approve it', { quotationId: row.id });
    }
  },
  async onApproved(tx, approval, actor) {
    const row = await lockQuotation(tx, actor.companyId, approval.docId);
    assertStatus(row, 'PENDING_APPROVAL');
    assertValid(row);
    await assertSalesCustomer(tx, actor.companyId, row.customerId);
    await assertWithinMrp(tx, row);
    await assertQualityAgreementsOf(tx, actor.companyId, (await repo.quotationLinesOf(tx, [row.id])).map((l) => l.itemId), row.quotationDate);
    await transition(tx, QuotationMoves, { entityId: row.id, to: 'APPROVED', actor });
  },
  async onRejected(tx, approval, actor, reason) {
    const row = await lockQuotation(tx, actor.companyId, approval.docId);
    assertStatus(row, 'PENDING_APPROVAL');
    await transition(tx, QuotationMoves, { entityId: row.id, to: 'DRAFT', actor, reason });
  },
});

async function move(auth: AuthContext, id: string, to: 'SENT' | 'ACCEPTED' | 'LOST', reason?: string): Promise<QuotationDto> {
  const from: Record<typeof to, QuotationStatus[]> = { SENT: ['APPROVED'], ACCEPTED: ['SENT'], LOST: ['APPROVED', 'SENT'] };
  await withTransaction(txContext(auth, reason ? `quotation ${to.toLowerCase()}: ${reason}` : `quotation ${to.toLowerCase()}`), async (tx) => {
    const row = await lockQuotation(tx, auth.companyId, id);
    await assertLatest(tx, row);
    assertStatus(row, ...from[to]);
    if (to !== 'LOST') {
      assertValid(row);
      await assertQualityAgreementsOf(tx, auth.companyId, (await repo.quotationLinesOf(tx, [id])).map((l) => l.itemId), row.quotationDate);
    }
    await transition(tx, QuotationMoves, { entityId: id, to, actor: auth, reason });
  });
  return getQuotation(auth, id);
}

/** APPROVED → SENT (given to the customer), while valid. */
export const sendQuotation = (auth: AuthContext, id: string) => move(auth, id, 'SENT');
/** SENT → ACCEPTED (the customer accepted), while valid. */
export const acceptQuotation = (auth: AuthContext, id: string) => move(auth, id, 'ACCEPTED');
/** APPROVED / SENT → LOST, with a reason. */
export const loseQuotation = (auth: AuthContext, id: string, reason: string) => move(auth, id, 'LOST', reason);

/**
 * A change to an APPROVED or SENT quotation: a new DRAFT version (same number, version + 1) with its lines, re-priced
 * when saved or submitted. The version it replaces moves no more (QUOTATION_SUPERSEDED).
 */
export async function reviseQuotation(auth: AuthContext, id: string, reason: string): Promise<QuotationDto> {
  const newId = await withTransaction(txContext(auth, `revise quotation: ${reason}`), async (tx) => {
    const row = await lockQuotation(tx, auth.companyId, id);
    await assertLatest(tx, row);
    assertStatus(row, 'APPROVED', 'SENT');
    const lines = await repo.quotationLinesOf(tx, [id]);
    const today = companyToday();
    const created = await repo.insertQuotation(tx, {
      docNo: row.docNo,
      version: row.version + 1,
      supersedesId: row.id,
      revisionReason: reason.trim(),
      customerId: row.customerId,
      quotationDate: today,
      validUntil: row.validUntil < today ? today : row.validUntil,
      currency: row.currency,
      notes: row.notes,
      totalAmount: row.totalAmount,
      maxDiscountPercent: row.maxDiscountPercent,
    });
    await recordInitialStatus(tx, QuotationMoves, { entityId: created, to: 'DRAFT', actor: auth, reason: `New version of ${row.docNo} v${row.version}: ${reason}` });
    await repo.replaceQuotationLines(
      tx,
      created,
      // Copied as they were (formula costs included); re-priced and re-costed when saved or submitted.
      lines.map((l) => ({
        lineNo: l.lineNo,
        itemId: l.itemId,
        uomId: l.uomId,
        qty: l.qty,
        rmCost: l.rmCost,
        pmCost: l.pmCost,
        conversionCost: l.conversionCost,
        overheadCost: l.overheadCost,
        margin: l.margin,
        rmCostSource: l.rmCostSource,
        rmFormulaCost: l.rmFormulaCost,
        pmCostSource: l.pmCostSource,
        pmFormulaCost: l.pmFormulaCost,
        formulaId: l.formulaId,
        costGaps: l.costGaps,
        sheetPrice: l.sheetPrice,
        priceListId: l.priceListId,
        listPrice: l.listPrice,
        referencePrice: l.referencePrice,
        unitPrice: l.unitPrice,
        pricePer1000: l.pricePer1000,
        discountPercent: l.discountPercent,
        lineAmount: l.lineAmount,
        notes: l.notes,
      })),
    );
    return created;
  });
  return getQuotation(auth, newId);
}

/**
 * The formula cost of a product in a unit, for pre-filling a cost sheet (read-only; engines/costing): RM and PM per
 * 1,000 from the APPROVED formula × the latest lot costs today (landed cost included). Blank (null) buckets are marked in `gaps`.
 */
export async function formulaCost(auth: AuthContext, query: FormulaCostQuery): Promise<FormulaCostDto> {
  const product = (await salesProducts(db, auth.companyId, [query.itemId])).get(query.itemId);
  if (!product?.active) throw new AppError('VALIDATION_FAILED', 'The item is not an active product', { field: 'itemId' });
  await assertSalesUnit(db, auth.companyId, product, query.uomId);
  return formulaCostPer1000(db, auth.companyId, { ...query, on: companyToday() });
}

