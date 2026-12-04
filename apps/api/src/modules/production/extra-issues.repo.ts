// Extra issuances (core enhancement 2; 0075): the ISSUE rows of a batch's extra lot-plan rows. Production tables only;
// lot numbers, movement values and item names come through the inventory engine and masters services.
import { sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';

export type ExtraIssueRow = {
  issueId: string;
  orderId: string;
  batchNo: string;
  productItemId: string;
  materialLineNo: number;
  itemId: string;
  lotId: string;
  qty: string;
  reason: string;
  movementId: string;
  status: 'ISSUED' | 'VERIFIED';
  createdAt: Date;
  createdBy: string;
  verifiedBy: string | null;
  authorizationEsignId: string;
  deviationId: string | null;
};

/** Extra issues of one batch, of some batches, or of all (the caller filters on the issue movement's business date). */
export async function extraIssues(q: Queryable, companyId: string, f: { orderId?: string; orderIds?: string[] }): Promise<ExtraIssueRow[]> {
  const orderIds = f.orderIds ? `{${f.orderIds.join(',')}}` : null;
  const { rows } = await q.execute<ExtraIssueRow>(sql`
    SELECT i.id AS "issueId", i.order_id AS "orderId", o.batch_no AS "batchNo", p.item_id AS "productItemId",
      m.line_no AS "materialLineNo", m.item_id AS "itemId", l.lot_id AS "lotId", i.qty, l.extra_reason AS reason,
      i.movement_id AS "movementId", i.status, i.created_at AS "createdAt", i.created_by AS "createdBy",
      i.verified_by AS "verifiedBy", l.extra_esign_id AS "authorizationEsignId",
      l.extra_deviation_id AS "deviationId"
    FROM prod.material_issues i
    JOIN prod.production_order_lots l ON l.id = i.order_lot_id AND l.is_extra
    JOIN prod.production_order_materials m ON m.id = l.material_id
    JOIN prod.production_orders o ON o.id = i.order_id
    JOIN master.products p ON p.id = o.product_id
    WHERE i.company_id = ${companyId} AND i.kind = 'ISSUE'
      AND (${f.orderId ?? null}::bigint IS NULL OR i.order_id = ${f.orderId ?? null}::bigint)
      AND (${orderIds}::bigint[] IS NULL OR i.order_id = ANY(${orderIds}::bigint[]))
    ORDER BY i.created_at, i.id
    LIMIT 20001`);
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }));
}
