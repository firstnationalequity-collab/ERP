// Queries on the `inv` tables, for engines/inventory only. Balances are never written here: the ledger trigger
// (inv.apply_stock_movement) keeps them.
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { LotStatus } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { lots, stockBalances, stockMovements, stockReservations } from '../../db/schema/inv';

export type LotRow = typeof lots.$inferSelect;
export type MovementRow = typeof stockMovements.$inferSelect;
export type ReservationRow = typeof stockReservations.$inferSelect;

/** Both the movement and its GL entries are inserted in the same transaction. Keep the full database precision. */
export async function stockPostingTime(q: Queryable, companyId: string, id: string, sourceType: string, sourceId: string) {
  const [row] = await q.select({ at: sql<string>`${stockMovements.createdAt}::text` }).from(stockMovements)
    .where(and(eq(stockMovements.companyId, companyId), eq(stockMovements.id, id),
      eq(stockMovements.refDocType, sourceType), eq(stockMovements.refDocId, sourceId)));
  return row?.at;
}

export async function approvedStockQuantities(q: Queryable, companyId: string, itemIds: string[], asOf: string): Promise<Map<string, string>> {
  if (!itemIds.length) return new Map();
  const rows = await q.select({ itemId: lots.itemId, qty: sql<string>`
    sum(greatest(
      coalesce((select sum(b.qty) from inv.stock_balances b where b.lot_id = ${lots.id}), 0) -
      coalesce((select sum(r.qty) from inv.stock_reservations r where r.lot_id = ${lots.id} and r.qty > 0), 0),
      0))::numeric(18,4)::text`,
  }).from(lots).where(and(eq(lots.companyId, companyId), inArray(lots.itemId, itemIds),
    eq(lots.ownerType, 'OWN'), eq(lots.status, 'APPROVED'),
    sql`(${lots.expiryDate} IS NULL OR ${lots.expiryDate} > ${asOf}::date)`,
    sql`(${lots.retestDate} IS NULL OR ${lots.retestDate} > ${asOf}::date)`)).groupBy(lots.itemId);
  return new Map(rows.map((row) => [row.itemId, row.qty]));
}

export async function insertLot(tx: Tx, v: typeof lots.$inferInsert): Promise<LotRow> {
  const [row] = await tx.insert(lots).values(v).returning();
  if (!row) throw new Error('lot insert returned no row');
  return row;
}

export async function lotNumberExists(q: Queryable, companyId: string, itemId: string, lotNo: string) {
  const [row] = await q.select({ id: lots.id }).from(lots)
    .where(and(eq(lots.companyId, companyId), eq(lots.itemId, itemId), eq(lots.lotNo, lotNo))).limit(1);
  return Boolean(row);
}

export async function findLot(q: Queryable, companyId: string, id: string): Promise<LotRow | undefined> {
  const [row] = await q.select().from(lots).where(and(eq(lots.companyId, companyId), eq(lots.id, id)));
  return row;
}

/** SELECT ... FOR UPDATE on one lot (posting transactions lock lots before balances). */
export async function lockLot(tx: Tx, companyId: string, id: string): Promise<LotRow | undefined> {
  const [row] = await tx.select().from(lots).where(and(eq(lots.companyId, companyId), eq(lots.id, id))).for('update');
  return row;
}

/** The lot's ledger totals over all locations (= its stock and its value). */
export async function lotLedgerTotals(q: Queryable, lotId: string): Promise<{ qty: string; value: string }> {
  const [row] = await q
    .select({
      qty: sql<string>`COALESCE(sum(${stockMovements.qty}), 0)::text`,
      value: sql<string>`COALESCE(sum(${stockMovements.value}), 0)::text`,
    })
    .from(stockMovements)
    .where(eq(stockMovements.lotId, lotId));
  return row ?? { qty: '0', value: '0' };
}

/** Sets a lot's unit cost (only with the VALUE_ADJUSTMENT row that justifies it; DB check at commit, 0017). */
export async function setLotUnitCost(tx: Tx, lotId: string, unitCost: string): Promise<void> {
  await tx.update(lots).set({ unitCost }).where(eq(lots.id, lotId));
}

/** Marks a production lot's batch closed (once; DB guard 0017). */
export async function markBatchClosed(tx: Tx, lotId: string): Promise<LotRow> {
  const [row] = await tx.update(lots).set({ batchClosedAt: sql`now()` }).where(eq(lots.id, lotId)).returning();
  if (!row) throw new Error('lot update returned no row');
  return row;
}

/** Return lots of an original lot (their numbers give the next "-R" sequence). */
export async function returnLotsOf(q: Queryable, parentLotId: string): Promise<LotRow[]> {
  return q.select().from(lots).where(eq(lots.parentLotId, parentLotId)).orderBy(asc(lots.id));
}

/**
 * Net quantity dispatched to one customer from an original lot and its return lots, and net quantity that customer
 * returned into its return lots (owner 2026-11-18: a return never exceeds what went to THAT customer; 0018).
 */
export async function dispatchedAndReturned(
  q: Queryable,
  parentLotId: string,
  customerId: string,
): Promise<{ dispatched: string; returned: string }> {
  const [row] = await q
    .select({
      dispatched: sql<string>`COALESCE(-sum(${stockMovements.qty}) FILTER (WHERE ${stockMovements.movementType} = 'DISPATCH'), 0)::text`,
      returned: sql<string>`COALESCE(sum(${stockMovements.qty}) FILTER (WHERE ${stockMovements.movementType} = 'SALES_RETURN'), 0)::text`,
    })
    .from(stockMovements)
    .innerJoin(lots, eq(lots.id, stockMovements.lotId))
    .where(and(sql`(${lots.id} = ${parentLotId} OR ${lots.parentLotId} = ${parentLotId})`, eq(stockMovements.customerId, customerId)));
  return row ?? { dispatched: '0', returned: '0' };
}

/** Sum of a lot's OUTPUT rows (with their reversals): the provisional value booked at output. */
export async function outputValue(q: Queryable, lotId: string): Promise<string> {
  const [row] = await q
    .select({ v: sql<string>`COALESCE(sum(${stockMovements.value}), 0)::text` })
    .from(stockMovements)
    .where(and(eq(stockMovements.lotId, lotId), eq(stockMovements.movementType, 'OUTPUT')));
  return row?.v ?? '0';
}

/** The lot's balance rows, locked FOR UPDATE. */
export async function lockBalances(tx: Tx, lotId: string): Promise<{ locationId: string; qty: string }[]> {
  return tx
    .select({ locationId: stockBalances.locationId, qty: stockBalances.qty })
    .from(stockBalances)
    .where(eq(stockBalances.lotId, lotId))
    .orderBy(asc(stockBalances.locationId))
    .for('update');
}

export async function balancesOfLots(q: Queryable, lotIds: string[]): Promise<{ lotId: string; locationId: string; qty: string }[]> {
  if (lotIds.length === 0) return [];
  return q
    .select({ lotId: stockBalances.lotId, locationId: stockBalances.locationId, qty: stockBalances.qty })
    .from(stockBalances)
    .where(and(inArray(stockBalances.lotId, lotIds), sql`${stockBalances.qty} > 0`));
}

export async function insertMovement(tx: Tx, v: typeof stockMovements.$inferInsert): Promise<MovementRow> {
  const [row] = await tx.insert(stockMovements).values(v).returning();
  if (!row) throw new Error('stock movement insert returned no row');
  return row;
}

export async function findMovements(q: Queryable, companyId: string, ids: string[]): Promise<MovementRow[]> {
  if (ids.length === 0) return [];
  return q
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.companyId, companyId), inArray(stockMovements.id, ids)))
    .orderBy(asc(stockMovements.id));
}

export async function reversalsOf(q: Queryable, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await q.select({ of: stockMovements.reversalOf }).from(stockMovements).where(inArray(stockMovements.reversalOf, ids));
  return rows.flatMap((r) => (r.of ? [r.of] : []));
}

/** The lot's reservations, locked FOR UPDATE. */
export async function lockReservations(tx: Tx, lotId: string): Promise<ReservationRow[]> {
  return tx.select().from(stockReservations).where(eq(stockReservations.lotId, lotId)).orderBy(asc(stockReservations.id)).for('update');
}

export async function reservationsOfLots(q: Queryable, lotIds: string[]): Promise<ReservationRow[]> {
  if (lotIds.length === 0) return [];
  return q.select().from(stockReservations).where(and(inArray(stockReservations.lotId, lotIds), sql`${stockReservations.qty} > 0`));
}

export async function reservationsOfDocument(q: Queryable, companyId: string, refDocType: string, refDocId: string): Promise<ReservationRow[]> {
  return q
    .select()
    .from(stockReservations)
    .where(and(eq(stockReservations.companyId, companyId), eq(stockReservations.refDocType, refDocType), eq(stockReservations.refDocId, refDocId)))
    .orderBy(asc(stockReservations.id));
}

export async function insertReservation(tx: Tx, v: typeof stockReservations.$inferInsert): Promise<ReservationRow> {
  const [row] = await tx.insert(stockReservations).values(v).returning();
  if (!row) throw new Error('reservation insert returned no row');
  return row;
}

export async function setReservationQty(tx: Tx, id: string, qty: string): Promise<ReservationRow> {
  const [row] = await tx.update(stockReservations).set({ qty }).where(eq(stockReservations.id, id)).returning();
  if (!row) throw new Error('reservation update returned no row');
  return row;
}

export interface FefoLotRow {
  id: string;
  lotNo: string;
  expiryDate: string | null;
  retestDate: string | null;
  unitCost: string;
  ownerType: string;
  ownerCustomerId: string | null;
}

/**
 * Lots of an item in one status whose expiry and retest dates are after `asOf`, holding stock somewhere,
 * earliest expiry first (no expiry last), then oldest lot.
 */
export async function fefoLots(
  q: Queryable,
  f: { companyId: string; itemId: string; status: LotStatus; asOf: string; ownerCustomerId?: string | null },
): Promise<FefoLotRow[]> {
  const owner =
    f.ownerCustomerId === undefined
      ? sql`TRUE`
      : f.ownerCustomerId === null
        ? sql`${lots.ownerType} = 'OWN'`
        : sql`${lots.ownerCustomerId} = ${f.ownerCustomerId}`;
  return q
    .select({
      id: lots.id,
      lotNo: lots.lotNo,
      expiryDate: lots.expiryDate,
      retestDate: lots.retestDate,
      unitCost: lots.unitCost,
      ownerType: lots.ownerType,
      ownerCustomerId: lots.ownerCustomerId,
    })
    .from(lots)
    .where(
      and(
        eq(lots.companyId, f.companyId),
        eq(lots.itemId, f.itemId),
        eq(lots.status, f.status),
        sql`(${lots.expiryDate} IS NULL OR ${lots.expiryDate} > ${f.asOf}::date)`,
        f.status === 'RELEASED'
          ? sql`(${lots.source} <> 'PRODUCTION_OUTPUT' OR ${lots.batchClosedAt} IS NOT NULL)`
          : sql`(${lots.retestDate} IS NULL OR ${lots.retestDate} > ${f.asOf}::date)`,
        owner,
        sql`EXISTS (SELECT 1 FROM inv.stock_balances b WHERE b.lot_id = ${lots.id} AND b.qty > 0)`,
      ),
    )
    .orderBy(sql`${lots.expiryDate} ASC NULLS LAST`, asc(lots.id));
}

export async function findLots(q: Queryable, companyId: string, ids: string[]): Promise<LotRow[]> {
  if (ids.length === 0) return [];
  return q.select().from(lots).where(and(eq(lots.companyId, companyId), inArray(lots.id, ids)));
}

/** The original (not reversal) movements a document posted, oldest first. */
export async function movementsOfDocument(q: Queryable, companyId: string, refDocType: string, refDocId: string): Promise<MovementRow[]> {
  return q
    .select()
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.companyId, companyId),
        eq(stockMovements.refDocType, refDocType),
        eq(stockMovements.refDocId, refDocId),
        sql`${stockMovements.reversalOf} IS NULL`,
      ),
    )
    .orderBy(asc(stockMovements.id));
}

/**
 * Per lot: movements other than the document's own (and their reversals) and rounding sweeps, status changes after
 * creation, and reservations ever made. Mirrors SQL purch.grn_lot_untouched (0028).
 */
export async function lotTouches(
  q: Queryable,
  lotIds: string[],
  refDocType: string,
  refDocId: string,
  own: { refDocType: string; refDocIds: string[] },
): Promise<{ lotId: string; lotNo: string; otherMovements: number; statusChanges: number; reservations: number }[]> {
  if (lotIds.length === 0) return [];
  const ids = sql.join(lotIds.map((id) => sql`${id}::bigint`), sql`, `);
  const ownIds = own.refDocIds.length ? sql.join(own.refDocIds.map((id) => sql`${id}::bigint`), sql`, `) : sql`NULL::bigint`;
  const res = await q.execute<{ lot_id: string; lot_no: string; other_movements: string; status_changes: string; reservations: string }>(sql`
    SELECT l.id::text AS lot_id, l.lot_no,
           (SELECT count(*) FROM inv.stock_movements m
             WHERE m.lot_id = l.id AND m.movement_type <> 'ROUNDING_SWEEP'
               AND NOT (m.ref_doc_type = ${refDocType} AND m.ref_doc_id = ${refDocId}::bigint
                        AND m.movement_type = 'RECEIPT')
               AND NOT (m.movement_type = 'VALUE_ADJUSTMENT' AND m.ref_doc_type = ${own.refDocType}
                        AND m.ref_doc_id IN (${ownIds})))::text AS other_movements,
           (SELECT count(*) - 1 FROM core.status_history h
             WHERE h.entity_table = 'inv.lots' AND h.entity_id = l.id::text)::text AS status_changes,
           (SELECT count(*) FROM inv.stock_reservations r WHERE r.lot_id = l.id)::text AS reservations
      FROM inv.lots l WHERE l.id IN (${ids}) ORDER BY l.id`);
  return res.rows.map((r) => ({
    lotId: r.lot_id,
    lotNo: r.lot_no,
    otherMovements: Number(r.other_movements),
    statusChanges: Number(r.status_changes),
    reservations: Number(r.reservations),
  }));
}

/** Ids of lots whose number contains `search` (case-insensitive), at most 500. */
export async function lotIdsMatching(q: Queryable, companyId: string, search: string): Promise<string[]> {
  const like = `%${search.replace(/[\%_]/g, (c) => `\${c}`)}%`;
  const rows = await q.select({ id: lots.id }).from(lots).where(and(eq(lots.companyId, companyId), sql`${lots.lotNo} ILIKE ${like}`)).limit(500);
  return rows.map((r) => r.id);
}

/** Ids of the lots of these items. */
export async function lotIdsOfItems(q: Queryable, companyId: string, itemIds: string[]): Promise<string[]> {
  if (itemIds.length === 0) return [];
  const rows = await q.select({ id: lots.id }).from(lots).where(and(eq(lots.companyId, companyId), inArray(lots.itemId, itemIds)));
  return rows.map((r) => r.id);
}

/** Ids of the lots in these statuses, oldest first, at most `limit`. */
export async function lotIdsByStatus(q: Queryable, companyId: string, statuses: LotStatus[], limit: number): Promise<string[]> {
  if (statuses.length === 0) return [];
  const rows = await q
    .select({ id: lots.id })
    .from(lots)
    .where(and(eq(lots.companyId, companyId), inArray(lots.status, statuses)))
    .orderBy(asc(lots.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** Sets the QC values of an approved lot (only with its QC disposition in the same transaction; DB guard 0037). */
export async function setLotQcValues(tx: Tx, lotId: string, values: { assayPct?: string; waterPct?: string; retestDate?: string }): Promise<void> {
  if (Object.keys(values).length === 0) return;
  await tx.update(lots).set(values).where(eq(lots.id, lotId));
}

/** Sets a lot's mfg / expiry / retest dates (only with a QC date correction in the same transaction; DB guard 0043). */
export async function setLotDates(tx: Tx, lotId: string, dates: { mfgDate: string | null; expiryDate: string | null; retestDate: string | null }): Promise<void> {
  await tx.update(lots).set(dates).where(eq(lots.id, lotId));
}

/**
 * Lots the nightly job moves (0041): APPROVED with the expiry or retest date reached, RETEST_DUE with the expiry
 * reached. Every company, oldest first. `today` is the company's business date.
 */
export async function lotsWithDatesReached(q: Queryable, today: string): Promise<{ id: string; companyId: string }[]> {
  return q
    .select({ id: lots.id, companyId: lots.companyId })
    .from(lots)
    .where(
      sql`(${lots.status} = 'APPROVED' AND (${lots.expiryDate} <= ${today} OR ${lots.retestDate} <= ${today}))
          OR (${lots.status} IN ('RETEST_DUE', 'RELEASED') AND ${lots.expiryDate} <= ${today})`,
    )
    .orderBy(asc(lots.id));
}

/**
 * Per item: the latest RECEIPT of an own (not customer-owned) lot on or before `on` that is not a reversal and has
 * not been reversed (by movement date, then id).
 */
export async function latestReceipts(q: Queryable, companyId: string, itemIds: string[], on: string) {
  if (itemIds.length === 0) return [];
  const rows = await q.execute<{
    item_id: string;
    movement_id: string;
    lot_id: string;
    lot_no: string;
    movement_date: string;
    lot_unit_cost: string;
    receipt_unit_cost: string;
  }>(sql`
    SELECT DISTINCT ON (l.item_id) l.item_id::text AS item_id, m.id::text AS movement_id, l.id::text AS lot_id, l.lot_no,
           to_char(m.movement_date, 'YYYY-MM-DD') AS movement_date, l.unit_cost::text AS lot_unit_cost, m.unit_cost::text AS receipt_unit_cost
      FROM ${stockMovements} m
      JOIN ${lots} l ON l.id = m.lot_id
     WHERE l.company_id = ${companyId} AND l.item_id IN (${sql.join(itemIds.map((id) => sql`${id}`), sql`, `)})
       AND l.owner_type = 'OWN' AND m.movement_type = 'RECEIPT' AND m.reversal_of IS NULL AND m.movement_date <= ${on}
       AND NOT EXISTS (SELECT 1 FROM ${stockMovements} r WHERE r.reversal_of = m.id)
     ORDER BY l.item_id, m.movement_date DESC, m.id DESC`);
  return rows.rows;
}

/** Stock of an item per lot status (lots with stock only): own stock (owner null) or one toll customer's. */
export async function stockByStatus(
  q: Queryable,
  companyId: string,
  itemId: string,
  ownerCustomerId: string | null,
): Promise<{ status: LotStatus; lotNo: string; qty: string }[]> {
  return q
    .select({ status: lots.status, lotNo: lots.lotNo, qty: sql<string>`sum(${stockBalances.qty})::numeric(18,4)::text` })
    .from(lots)
    .innerJoin(stockBalances, eq(stockBalances.lotId, lots.id))
    .where(
      and(
        eq(lots.companyId, companyId),
        eq(lots.itemId, itemId),
        ownerCustomerId === null ? eq(lots.ownerType, 'OWN') : eq(lots.ownerCustomerId, ownerCustomerId),
        sql`${stockBalances.qty} > 0`,
      ),
    )
    .groupBy(lots.status, lots.lotNo)
    .orderBy(asc(lots.lotNo));
}

/** Lot balances above zero with their lot's item, owner, unit cost and status (all, or only of these lots). */
export async function positiveBalances(
  q: Queryable,
  companyId: string,
  lotIds?: string[],
): Promise<{ lotId: string; locationId: string; itemId: string; qty: string; ownerType: string; unitCost: string; lotStatus: LotStatus }[]> {
  if (lotIds && lotIds.length === 0) return [];
  return q
    .select({
      lotId: stockBalances.lotId,
      locationId: stockBalances.locationId,
      itemId: lots.itemId,
      qty: stockBalances.qty,
      ownerType: lots.ownerType,
      unitCost: lots.unitCost,
      lotStatus: lots.status,
    })
    .from(stockBalances)
    .innerJoin(lots, eq(lots.id, stockBalances.lotId))
    .where(and(eq(lots.companyId, companyId), sql`${stockBalances.qty} > 0`, lotIds ? inArray(stockBalances.lotId, lotIds) : undefined))
    .orderBy(asc(stockBalances.locationId), asc(lots.lotNo), asc(stockBalances.lotId));
}

/**
 * Planning (0107): per item and owner (NULL = Albert), the free usable stock (APPROVED material / RELEASED FG lots,
 * not expired or past retest on `asOf`, minus reservations) and the stock still in quality control (QUARANTINE,
 * UNDER_TEST, minus reservations). usableAll ignores reservations (FG picked for a sales order still counts against
 * that order's open quantity). Base units.
 */
export async function planningStock(q: Queryable, companyId: string, itemIds: string[], asOf: string) {
  if (!itemIds.length) return [];
  const { rows } = await q.execute<{ itemId: string; ownerCustomerId: string | null; usable: string; usableAll: string; pending: string }>(sql`
    WITH free AS (
      SELECT l.item_id, CASE WHEN l.owner_type = 'OWN' THEN NULL ELSE l.owner_customer_id END AS owner, l.status,
             l.expiry_date, l.retest_date,
             coalesce((SELECT sum(b.qty) FROM inv.stock_balances b WHERE b.lot_id = l.id), 0) AS on_hand,
             greatest(coalesce((SELECT sum(b.qty) FROM inv.stock_balances b WHERE b.lot_id = l.id), 0)
                    - coalesce((SELECT sum(r.qty) FROM inv.stock_reservations r WHERE r.lot_id = l.id AND r.qty > 0), 0), 0) AS qty
        FROM inv.lots l
       WHERE l.company_id = ${companyId} AND l.item_id = ANY(${`{${itemIds.join(',')}}`}::bigint[])
         AND l.status IN ('APPROVED', 'RELEASED', 'QUARANTINE', 'UNDER_TEST')
    )
    SELECT item_id::text AS "itemId", owner::text AS "ownerCustomerId",
           coalesce(sum(qty) FILTER (WHERE status IN ('APPROVED', 'RELEASED')
             AND (expiry_date IS NULL OR expiry_date > ${asOf}::date) AND (retest_date IS NULL OR retest_date > ${asOf}::date)), 0)::numeric(18,4)::text AS usable,
           coalesce(sum(on_hand) FILTER (WHERE status IN ('APPROVED', 'RELEASED')
             AND (expiry_date IS NULL OR expiry_date > ${asOf}::date) AND (retest_date IS NULL OR retest_date > ${asOf}::date)), 0)::numeric(18,4)::text AS "usableAll",
           coalesce(sum(qty) FILTER (WHERE status IN ('QUARANTINE', 'UNDER_TEST')), 0)::numeric(18,4)::text AS pending
      FROM free GROUP BY item_id, owner`);
  return rows;
}
