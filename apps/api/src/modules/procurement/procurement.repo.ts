// Queries for the purch schema (0023). No business rules here; services hold them.
import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { poLines, prExcessAuthorizations, prLines, purchaseOrders, purchaseRequisitions } from '../../db/schema/purch';

export type PrRow = typeof purchaseRequisitions.$inferSelect;
export type PrLineRow = typeof prLines.$inferSelect;
export type PoRow = typeof purchaseOrders.$inferSelect;
export type PoLineRow = typeof poLines.$inferSelect;

export async function findPoByDocNo(q: Queryable, companyId: string, docNo: string) {
  const [row] = await q.select().from(purchaseOrders).where(and(eq(purchaseOrders.companyId, companyId),
    sql`lower(${purchaseOrders.docNo}) = lower(${docNo})`));
  return row;
}

export interface Paging {
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------- requisitions

export async function insertPr(
  q: Queryable,
  v: { docNo: string; prDate: string; requiredBy: string | null; department: string | null; notes: string | null },
): Promise<string> {
  const [row] = await q.insert(purchaseRequisitions).values({ ...v, status: 'DRAFT' }).returning({ id: purchaseRequisitions.id });
  if (!row) throw new Error('requisition insert returned no row');
  return row.id;
}

export async function updatePrHeader(
  q: Queryable,
  id: string,
  v: { prDate: string; requiredBy: string | null; department: string | null; notes: string | null },
): Promise<void> {
  await q.update(purchaseRequisitions).set(v).where(eq(purchaseRequisitions.id, id));
}

export async function findPr(q: Queryable, companyId: string, id: string, lock = false): Promise<PrRow | undefined> {
  const query = q
    .select()
    .from(purchaseRequisitions)
    .where(and(eq(purchaseRequisitions.companyId, companyId), eq(purchaseRequisitions.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listPrs(
  q: Queryable,
  companyId: string,
  f: { status?: string; search?: string },
  paging: Paging,
): Promise<{ rows: PrRow[]; total: number }> {
  const where: SQL[] = [eq(purchaseRequisitions.companyId, companyId)];
  if (f.status) where.push(sql`${purchaseRequisitions.status} = ${f.status}`);
  if (f.search) {
    const s = `%${f.search}%`;
    const cond = or(ilike(purchaseRequisitions.docNo, s), ilike(purchaseRequisitions.department, s), ilike(purchaseRequisitions.notes, s));
    if (cond) where.push(cond);
  }
  const rows = await q
    .select()
    .from(purchaseRequisitions)
    .where(and(...where))
    .orderBy(desc(purchaseRequisitions.id))
    .limit(paging.limit)
    .offset(paging.offset);
  const [c] = await q.select({ n: count() }).from(purchaseRequisitions).where(and(...where));
  return { rows, total: Number(c?.n ?? 0) };
}

export async function prLinesOf(q: Queryable, prIds: string[]): Promise<PrLineRow[]> {
  if (prIds.length === 0) return [];
  return q.select().from(prLines).where(inArray(prLines.prId, prIds)).orderBy(asc(prLines.prId), asc(prLines.lineNo));
}

export async function prLinesByIds(q: Queryable, companyId: string, ids: string[]): Promise<(PrLineRow & { prDocNo: string })[]> {
  if (ids.length === 0) return [];
  const rows = await q
    .select({ l: prLines, prDocNo: purchaseRequisitions.docNo })
    .from(prLines)
    .innerJoin(purchaseRequisitions, eq(purchaseRequisitions.id, prLines.prId))
    .where(and(eq(prLines.companyId, companyId), inArray(prLines.id, ids)));
  return rows.map((r) => ({ ...r.l, prDocNo: r.prDocNo }));
}

export async function replacePrLines(
  q: Queryable,
  prId: string,
  lines: { lineNo: number; itemId: string; qty: string; notes: string | null; approvedStockQty: string; openPoQty: string; estUnitCost: string | null }[],
): Promise<void> {
  await q.delete(prLines).where(eq(prLines.prId, prId));
  if (lines.length > 0) await q.insert(prLines).values(lines.map((l) => ({ ...l, prId })));
}

export async function openOrderQuantities(q: Queryable, companyId: string, itemIds: string[]): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const rows = await q.select({ itemId: poLines.itemId,
    qty: sql<string>`sum(greatest(${poLines.qty} - ${poLines.receivedQty}, 0))::numeric(18,4)::text`,
  }).from(poLines)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, poLines.poId))
    .where(and(eq(poLines.companyId, companyId), inArray(poLines.itemId, itemIds),
      inArray(purchaseOrders.status, ['APPROVED', 'PARTIALLY_RECEIVED'])))
    .groupBy(poLines.itemId);
  return new Map(rows.map((row) => [row.itemId, row.qty]));
}

/** For each requisition line already on a PO: the PO id and number. */
/** Free the requisition links of a cancelled PO (pr_line_id → released_pr_line_id); the requisitions touched, by id. */
export async function freePrLinks(q: Queryable, poId: string): Promise<string[]> {
  const freed = await q
    .update(poLines)
    .set({ releasedPrLineId: sql`${poLines.prLineId}`, prLineId: null })
    .where(and(eq(poLines.poId, poId), sql`${poLines.prLineId} IS NOT NULL`))
    .returning({ prLineId: poLines.releasedPrLineId });
  const ids = freed.flatMap((f) => (f.prLineId ? [f.prLineId] : []));
  if (ids.length === 0) return [];
  const rows = await q.selectDistinct({ prId: prLines.prId }).from(prLines).where(inArray(prLines.id, ids)).orderBy(prLines.prId);
  return rows.map((r) => r.prId);
}

export async function ordersOfPrLines(q: Queryable, prLineIds: string[]): Promise<Map<string, { poId: string; poDocNo: string }>> {
  if (prLineIds.length === 0) return new Map();
  const rows = await q
    .select({ prLineId: poLines.prLineId, poId: purchaseOrders.id, poDocNo: purchaseOrders.docNo })
    .from(poLines)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, poLines.poId))
    .where(inArray(poLines.prLineId, prLineIds));
  return new Map(rows.flatMap((r) => (r.prLineId ? [[r.prLineId, { poId: r.poId, poDocNo: r.poDocNo }] as const] : [])));
}

/** Lines of a requisition not yet on any PO. */
export async function unorderedPrLineCount(q: Queryable, prId: string): Promise<number> {
  const [c] = await q
    .select({ n: count() })
    .from(prLines)
    .where(and(eq(prLines.prId, prId), sql`purch.committed_pr_qty(${prLines.id}) < ${prLines.qty}`));
  return Number(c?.n ?? 0);
}

export async function requisitionLineQuantities(q: Queryable, lineIds: string[], excludingPo?: string) {
  if (!lineIds.length) return new Map<string, { ordered: string; excess: string }>();
  const rows = await q.select({ id: prLines.id,
    ordered: sql<string>`purch.committed_pr_qty(${prLines.id}, ${excludingPo ?? null}::bigint)::text`,
    excess: sql<string>`(SELECT coalesce(sum(a.qty),0) FROM purch.pr_excess_authorizations a WHERE a.pr_line_id = "pr_lines"."id")::text`,
  }).from(prLines).where(inArray(prLines.id, lineIds));
  return new Map(rows.map(({ id, ordered, excess }) => [id, { ordered, excess }]));
}

export async function addExcessAuthorization(tx: Tx, values: { prLineId: string; qty: string; esignId: string; reason: string }) {
  await tx.insert(prExcessAuthorizations).values(values);
}

// ---------------------------------------------------------------- purchase orders

export interface PoHeaderValues {
  noPrReason: string | null;
  poDate: string;
  vendorId: string;
  poType: PoRow['poType'];
  currency: string;
  incoterm: PoRow['incoterm'];
  deliveryDate: string | null;
  notes: string | null;
  totalAmount: string;
}

export async function insertPo(q: Queryable, v: PoHeaderValues & { docNo: string }): Promise<string> {
  const [row] = await q.insert(purchaseOrders).values({ ...v, status: 'DRAFT' }).returning({ id: purchaseOrders.id });
  if (!row) throw new Error('purchase order insert returned no row');
  return row.id;
}

export async function updatePoHeader(q: Queryable, id: string, v: PoHeaderValues): Promise<void> {
  await q.update(purchaseOrders).set(v).where(eq(purchaseOrders.id, id));
}

export async function findPo(q: Queryable, companyId: string, id: string, lock = false): Promise<PoRow | undefined> {
  const query = q.select().from(purchaseOrders).where(and(eq(purchaseOrders.companyId, companyId), eq(purchaseOrders.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listPos(
  q: Queryable,
  companyId: string,
  f: { status?: string; search?: string; vendorId?: string },
  paging: Paging,
): Promise<{ rows: PoRow[]; total: number }> {
  const where: SQL[] = [eq(purchaseOrders.companyId, companyId)];
  if (f.status) where.push(sql`${purchaseOrders.status} = ${f.status}`);
  if (f.vendorId) where.push(eq(purchaseOrders.vendorId, f.vendorId));
  if (f.search) {
    const s = `%${f.search}%`;
    const cond = or(ilike(purchaseOrders.docNo, s), ilike(purchaseOrders.notes, s));
    if (cond) where.push(cond);
  }
  const rows = await q
    .select()
    .from(purchaseOrders)
    .where(and(...where))
    .orderBy(desc(purchaseOrders.id))
    .limit(paging.limit)
    .offset(paging.offset);
  const [c] = await q.select({ n: count() }).from(purchaseOrders).where(and(...where));
  return { rows, total: Number(c?.n ?? 0) };
}

export async function poLinesOf(q: Queryable, poIds: string[]): Promise<PoLineRow[]> {
  if (poIds.length === 0) return [];
  return q.select().from(poLines).where(inArray(poLines.poId, poIds)).orderBy(asc(poLines.poId), asc(poLines.lineNo));
}

export async function replacePoLines(
  q: Queryable,
  poId: string,
  lines: { lineNo: number; itemId: string; qty: string; unitPrice: string; lineAmount: string; prLineId: string | null; notes: string | null }[],
): Promise<void> {
  await q.delete(poLines).where(eq(poLines.poId, poId));
  if (lines.length > 0) await q.insert(poLines).values(lines.map((l) => ({ ...l, poId })));
}

export async function totalReceived(q: Queryable, poId: string): Promise<string> {
  const [row] = await q
    .select({ n: sql<string>`coalesce(sum(${poLines.receivedQty}), 0)::text` })
    .from(poLines)
    .where(eq(poLines.poId, poId));
  return row?.n ?? '0';
}

// ---------------------------------------------------------------- budget check (PRC-04, 0106)

export type RequisitionBudgetRow = {
  accountId: string;
  budgetId: string | null;
  periodId: string | null;
  budget: string | null;
  committed: string;
  requested: string;
  unpriced: number;
};

/** Per budget account of the requisition: its department's budget in the period, others' commitments, this request. */
export async function requisitionBudget(q: Queryable, prId: string): Promise<RequisitionBudgetRow[]> {
  const { rows } = await q.execute<RequisitionBudgetRow>(sql`
    SELECT x.account_id::text AS "accountId", x.budget_id::text AS "budgetId", x.period_id::text AS "periodId",
           x.budget::numeric(18,2)::text AS "budget", x.committed::numeric(18,2)::text AS "committed",
           x.requested::numeric(18,2)::text AS "requested", x.unpriced::int AS "unpriced"
      FROM purch.requisition_budget(${prId}::bigint) x ORDER BY x.account_id`);
  return rows;
}


/**
 * Planning supply (0107): per item, what is still to come on purchase orders in force (DRAFT, PENDING_APPROVAL,
 * APPROVED, PARTIALLY_RECEIVED: ordered − received) and on requisitions not yet ordered (DRAFT, PENDING_APPROVAL,
 * SUBMITTED: requested − already on a PO that is not cancelled). Base units.
 */
export async function planningSupply(q: Queryable, companyId: string, itemIds: string[]) {
  if (!itemIds.length) return new Map<string, { openPo: string; openPr: string }>();
  const ids = `{${itemIds.join(',')}}`;
  const { rows } = await q.execute<{ itemId: string; openPo: string; openPr: string }>(sql`
    WITH po AS (
      SELECT l.item_id, sum(greatest(l.qty - l.received_qty, 0)) AS qty
        FROM purch.po_lines l JOIN purch.purchase_orders p ON p.id = l.po_id
       WHERE p.company_id = ${companyId} AND l.item_id = ANY(${ids}::bigint[])
         AND p.status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_RECEIVED')
       GROUP BY l.item_id
    ), pr AS (
      SELECT l.item_id, sum(greatest(l.qty - purch.committed_pr_qty(l.id), 0)) AS qty
        FROM purch.pr_lines l JOIN purch.purchase_requisitions r ON r.id = l.pr_id
       WHERE r.company_id = ${companyId} AND l.item_id = ANY(${ids}::bigint[])
         AND r.status IN ('DRAFT', 'PENDING_APPROVAL', 'SUBMITTED')
       GROUP BY l.item_id
    )
    SELECT i.id::text AS "itemId", coalesce(po.qty, 0)::numeric(18,4)::text AS "openPo", coalesce(pr.qty, 0)::numeric(18,4)::text AS "openPr"
      FROM unnest(${ids}::bigint[]) AS i(id) LEFT JOIN po ON po.item_id = i.id LEFT JOIN pr ON pr.item_id = i.id`);
  return new Map(rows.map((r) => [r.itemId, { openPo: r.openPo, openPr: r.openPr }]));
}
