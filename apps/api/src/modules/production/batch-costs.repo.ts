import { sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { likePattern } from '../../db/list';

export async function batchCosts(q: Queryable, companyId: string, from: string, to: string, batchId?: string) {
  const { rows } = await q.execute<{
    id: string; batchNo: string; product: string; closedOn: string | null;
    outputQty: string | null; yieldPct: string | null; conversion: string | null;
    adjustment: string | null; variance: string | null; cost: string | null; toll: boolean;
  }>(sql`
    SELECT b.id, b.batch_no AS "batchNo", i.name AS product, c.close_date::text AS "closedOn",
      o.qty AS "outputQty", o.yield_pct AS "yieldPct", c.conversion_cost AS conversion,
      c.fg_adjustment AS adjustment, c.variance_value AS variance, c.batch_cost AS cost, b.customer_id IS NOT NULL AS toll
    FROM prod.production_orders b JOIN master.products p ON p.id = b.product_id JOIN master.items i ON i.id = p.item_id
    LEFT JOIN prod.batch_closes c ON c.order_id = b.id AND c.close_date <= ${to}::date
    LEFT JOIN prod.production_outputs o ON o.order_id = b.id AND o.status = 'VERIFIED'
    WHERE b.company_id = ${companyId} AND b.status <> 'CANCELLED'
      AND (${batchId ?? null}::bigint IS NOT NULL AND b.id = ${batchId ?? null}::bigint
        OR ${batchId ?? null}::bigint IS NULL AND coalesce(c.close_date, b.planned_date) BETWEEN ${from}::date AND ${to}::date)
    ORDER BY b.batch_no LIMIT 20001`);
  return rows;
}

export async function findReportBatches(q: Queryable, companyId: string, input: { id?: string; search?: string; offset?: number; limit?: number }) {
  const term = input.search ? likePattern(input.search) : null;
  const { rows } = await q.execute<{ id: string; code: string; name: string; total: number }>(sql`
    SELECT b.id, b.batch_no AS code, i.name, count(*) OVER ()::int AS total
    FROM prod.production_orders b JOIN master.products p ON p.id = b.product_id JOIN master.items i ON i.id = p.item_id
    WHERE b.company_id = ${companyId} AND b.status <> 'CANCELLED'
      AND (${input.id ?? null}::bigint IS NULL OR b.id = ${input.id ?? null}::bigint)
      AND (${term}::text IS NULL OR b.batch_no ILIKE ${term} OR i.name ILIKE ${term})
    ORDER BY b.batch_no LIMIT ${input.limit ?? 1} OFFSET ${input.offset ?? 0}`);
  return rows;
}
