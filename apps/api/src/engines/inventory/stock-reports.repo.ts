import { sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { likePattern } from '../../db/list';

interface InventoryFilter { itemId?: string; lotId?: string; locationId?: string }
interface LotRow { id: string; lot: string; item: string; itemCode: string }
interface ValuationRow extends LotRow { location: string; locationId: string | null; owner: string; quantity: string; value: string }
interface MovementRow extends LotRow {
  date: string; type: string; location: string; sourceType: string; sourceId: string; reversalOf: string | null;
  quantity: string; value: string; runningQty: string; runningValue: string; reason: string | null;
}

const locationName = sql`CASE WHEN loc.id IS NOT NULL THEN wh.code || ' / ' || loc.code ELSE 'Lot-level value adjustment' END`;

export async function stockValuation(q: Queryable, companyId: string, to: string, filter: InventoryFilter) {
  const { itemId, lotId, locationId } = filter;
  const { rows } = await q.execute(sql<ValuationRow>`
    WITH balances AS (
      SELECT m.lot_id, coalesce(m.to_location_id, m.from_location_id) AS location_id, sum(m.qty) AS quantity, sum(m.value) AS value
      FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id
      WHERE m.company_id = ${companyId} AND m.movement_date <= ${to}::date
        AND (${itemId ?? null}::bigint IS NULL OR l.item_id = ${itemId ?? null}::bigint)
        AND (${lotId ?? null}::bigint IS NULL OR l.id = ${lotId ?? null}::bigint)
        AND (${locationId ?? null}::bigint IS NULL OR coalesce(m.to_location_id, m.from_location_id) = ${locationId ?? null}::bigint)
      GROUP BY m.lot_id, location_id HAVING sum(m.qty) <> 0 OR sum(m.value) <> 0
    )
    SELECT l.id, l.lot_no AS lot, i.name AS item, i.code AS "itemCode", b.location_id AS "locationId", ${locationName} AS location,
      l.owner_type AS owner, b.quantity, b.value
    FROM balances b JOIN inv.lots l ON l.id = b.lot_id JOIN master.items i ON i.id = l.item_id
    LEFT JOIN master.locations loc ON loc.id = b.location_id LEFT JOIN master.warehouses wh ON wh.id = loc.warehouse_id
    ORDER BY i.code, l.id, b.location_id LIMIT 20001`);
  return rows as unknown as ValuationRow[];
}

export async function inventoryValue(q: Queryable, companyId: string, to: string): Promise<string> {
  const { rows } = await q.execute(sql`SELECT coalesce(sum(value), 0)::text AS value FROM inv.stock_movements
    WHERE company_id = ${companyId} AND movement_date <= ${to}::date`);
  return String(rows[0]?.value ?? '0');
}

export async function stockLedger(q: Queryable, companyId: string, from: string, to: string, filter: InventoryFilter) {
  const { itemId, lotId } = filter;
  const { rows } = await q.execute(sql<MovementRow>`
    WITH movements AS (
      SELECT m.id, m.movement_date, m.lot_id, m.movement_type, m.reason_code, m.ref_doc_type, m.ref_doc_id, m.reversal_of,
        m.qty, m.value, coalesce(m.to_location_id, m.from_location_id) AS location_id,
        sum(m.qty) OVER ordered AS running_qty, sum(m.value) OVER ordered AS running_value
      FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id
      WHERE m.company_id = ${companyId} AND m.movement_date <= ${to}::date
        AND (${itemId ?? null}::bigint IS NULL OR l.item_id = ${itemId ?? null}::bigint)
        AND (${lotId ?? null}::bigint IS NULL OR l.id = ${lotId ?? null}::bigint)
      WINDOW ordered AS (PARTITION BY m.lot_id ORDER BY m.movement_date, m.id ROWS UNBOUNDED PRECEDING)
    )
    SELECT m.id, m.movement_date::text AS date, l.lot_no AS lot, i.name AS item, i.code AS "itemCode",
      m.movement_type AS type, m.reason_code AS reason, ${locationName} AS location,
      m.ref_doc_type AS "sourceType", m.ref_doc_id AS "sourceId", m.reversal_of AS "reversalOf",
      m.qty AS quantity, m.value, m.running_qty AS "runningQty", m.running_value AS "runningValue"
    FROM movements m JOIN inv.lots l ON l.id = m.lot_id JOIN master.items i ON i.id = l.item_id
    LEFT JOIN master.locations loc ON loc.id = m.location_id LEFT JOIN master.warehouses wh ON wh.id = loc.warehouse_id
    WHERE m.movement_date >= ${from}::date ORDER BY m.movement_date, m.id LIMIT 20001`);
  return rows as unknown as MovementRow[];
}

export async function productionMaterialCosts(q: Queryable, companyId: string, batchIds: string[], to: string) {
  if (batchIds.length === 0) return new Map<string, { issued: string; returned: string; hasOutput: boolean }>();
  const ids = sql.join(batchIds.map((id) => sql`${id}::bigint`), sql`, `);
  const { rows } = await q.execute<{ id: string; issued: string; returned: string; hasOutput: boolean }>(sql`
    SELECT ref_doc_id AS id, coalesce(-sum(value) FILTER (WHERE movement_type = 'ISSUE'), 0) AS issued,
      coalesce(sum(value) FILTER (WHERE movement_type = 'ISSUE_RETURN'), 0) AS returned,
      bool_or(movement_type = 'OUTPUT') AS "hasOutput"
    FROM inv.stock_movements
    WHERE company_id = ${companyId} AND movement_date <= ${to}::date AND ref_doc_type = 'PROD_ORDER'
      AND ref_doc_id IN (${ids}) AND movement_type IN ('ISSUE', 'ISSUE_RETURN', 'OUTPUT')
    GROUP BY ref_doc_id`);
  return new Map(rows.map(({ id, issued, returned, hasOutput }) => [id, { issued, returned, hasOutput }]));
}

export async function inventoryReportLots(q: Queryable, companyId: string, input: { id?: string; itemId?: string; search?: string; offset?: number; limit?: number }) {
  const term = input.search ? likePattern(input.search) : null;
  const { rows } = await q.execute<{ id: string; code: string; name: string; total: number }>(sql`
    SELECT l.id, l.lot_no AS code, i.name, count(*) OVER ()::int AS total
    FROM inv.lots l JOIN master.items i ON i.id = l.item_id
    WHERE l.company_id = ${companyId}
      AND (${input.id ?? null}::bigint IS NULL OR l.id = ${input.id ?? null}::bigint)
      AND (${input.itemId ?? null}::bigint IS NULL OR l.item_id = ${input.itemId ?? null}::bigint)
      AND (${term}::text IS NULL OR l.lot_no ILIKE ${term} OR i.code ILIKE ${term})
    ORDER BY l.lot_no, l.id LIMIT ${input.limit ?? 1} OFFSET ${input.offset ?? 0}`);
  return rows;
}

/** Own-stock ledger value of one item category, every movement (what a remap of its inventory account moves; 0074). */
export async function ownStockValueOfCategory(q: Queryable, companyId: string, categoryId: string): Promise<string> {
  const { rows } = await q.execute<{ value: string }>(sql`
    SELECT coalesce(sum(m.value), 0)::numeric(18,2)::text AS value
    FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id JOIN master.items i ON i.id = l.item_id
    WHERE m.company_id = ${companyId} AND l.owner_type = 'OWN' AND i.category_id = ${categoryId}`);
  return rows[0]?.value ?? '0.00';
}

/** Own-stock ledger value per item category on a date (for the inventory-to-GL reconciliation per account). */
export async function ownStockValueByCategory(q: Queryable, companyId: string, to: string) {
  const { rows } = await q.execute<{ categoryId: string; value: string }>(sql`
    SELECT i.category_id::text AS "categoryId", sum(m.value)::text AS value
    FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id JOIN master.items i ON i.id = l.item_id
    WHERE m.company_id = ${companyId} AND m.movement_date <= ${to}::date AND l.owner_type = 'OWN'
    GROUP BY i.category_id`);
  return rows;
}

/**
 * Controlled-substance register (API-06, 0109): the item's lots with their opening quantity at `from` and every
 * movement from `from` to `to` with the lot's running balance. Transfers between locations (TRANSFER_OUT / _IN, net
 * zero on the lot) and value-only rows (qty 0) are left out. Lots with neither stock at `from` nor movements are left out.
 */
export async function controlledRegister(q: Queryable, companyId: string, itemId: string, from: string, to: string) {
  const { rows } = await q.execute<{
    lotId: string; lotNo: string; status: string; ownerType: string; opening: string;
    movementId: string | null; date: string | null; movementType: string | null; refDocType: string | null; refDocId: string | null;
    qty: string | null; balance: string | null; createdBy: string | null;
  }>(sql`
    WITH mv AS (
      SELECT m.id, m.lot_id, m.movement_date, m.movement_type, m.ref_doc_type, m.ref_doc_id, m.qty, m.created_by,
             sum(m.qty) OVER (PARTITION BY m.lot_id ORDER BY m.movement_date, m.id ROWS UNBOUNDED PRECEDING) AS balance
        FROM inv.stock_movements m JOIN inv.lots l ON l.id = m.lot_id
       WHERE m.company_id = ${companyId} AND l.item_id = ${itemId} AND m.movement_date <= ${to}::date AND m.qty <> 0
         AND m.movement_type NOT IN ('TRANSFER_OUT', 'TRANSFER_IN')
    ),
    opening AS (
      SELECT lot_id, coalesce(sum(qty) FILTER (WHERE movement_date < ${from}::date), 0) AS qty,
             count(*) FILTER (WHERE movement_date >= ${from}::date) AS moves
        FROM mv GROUP BY lot_id
    )
    SELECT l.id::text AS "lotId", l.lot_no AS "lotNo", l.status, l.owner_type AS "ownerType", o.qty::text AS opening,
           mv.id::text AS "movementId", mv.movement_date::text AS date, mv.movement_type AS "movementType",
           mv.ref_doc_type AS "refDocType", mv.ref_doc_id::text AS "refDocId", mv.qty::text AS qty, mv.balance::text AS balance,
           mv.created_by::text AS "createdBy"
      FROM opening o JOIN inv.lots l ON l.id = o.lot_id
      LEFT JOIN mv ON mv.lot_id = o.lot_id AND mv.movement_date >= ${from}::date
     WHERE o.qty <> 0 OR o.moves > 0
     ORDER BY l.lot_no, l.id, mv.movement_date, mv.id
     LIMIT 20001`);
  return rows;
}
