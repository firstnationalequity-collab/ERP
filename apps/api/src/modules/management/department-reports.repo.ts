import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client';

export interface Scope { companyId: string; from: string; to: string; }
export type ReportRecord = Record<string, string | null> & { key: string };
export async function selectReport(query: SQL): Promise<ReportRecord[]> {
  return (await db.execute<ReportRecord>(sql`SELECT * FROM (${query}) report LIMIT 20001`)).rows;
}

export const requisitionLeadTime = ({ companyId, from, to }: Scope) => sql`
  SELECT l.id::text AS key, pr.doc_no AS requisition, pr.pr_date::text AS requested, pr.department,
    po.id::text AS source_id, po.doc_no AS source, po.po_date::text AS issued, (po.po_date-pr.pr_date)::text AS days,
    v.code AS vendor, i.code AS item, l.qty::text AS quantity
  FROM purch.purchase_orders po JOIN purch.po_lines l ON l.po_id=po.id
  JOIN purch.pr_lines pl ON pl.id=l.pr_line_id
  JOIN purch.purchase_requisitions pr ON pr.id=pl.pr_id
  JOIN master.items i ON i.id=l.item_id JOIN master.vendors v ON v.id=po.vendor_id
  WHERE po.company_id=${companyId}::bigint AND po.po_date BETWEEN ${from}::date AND ${to}::date
    AND po.status IN ('APPROVED','PARTIALLY_RECEIVED','RECEIVED','CLOSED')
  ORDER BY po.po_date,po.id,l.line_no`;

export const vendorPerformance = ({ companyId, from, to }: Scope) => sql`
  WITH due_lines AS MATERIALIZED (
    SELECT l.id,l.qty,p.vendor_id,p.delivery_date,p.id AS po_id
    FROM purch.purchase_orders p JOIN purch.po_lines l ON l.po_id=p.id
    WHERE p.company_id=${companyId}::bigint AND p.delivery_date BETWEEN ${from}::date AND ${to}::date
      AND p.status IN ('APPROVED','PARTIALLY_RECEIVED','RECEIVED','CLOSED')
  ), receipts AS (
    SELECT d.id, g.grn_date, gl.id AS receipt_line_id, gl.qty, gl.lot_id, EXISTS (
      SELECT FROM core.status_history h WHERE h.company_id=${companyId}::bigint AND h.entity_table='inv.lots'
        AND h.entity_id=gl.lot_id::text AND h.to_status='REJECTED'
    ) AS rejected
    FROM due_lines d JOIN purch.grn_lines gl ON gl.po_line_id=d.id
    JOIN purch.grns g ON g.id=gl.grn_id AND g.status='POSTED' AND g.grn_date<=${to}::date
  ), scored AS (
    SELECT d.po_id,d.vendor_id,d.id,
      coalesce(sum(r.qty) FILTER(WHERE r.grn_date<=d.delivery_date),0)>=d.qty AS on_time,
      count(r.receipt_line_id) AS received_lots, count(r.receipt_line_id) FILTER(WHERE r.rejected) AS rejected_lots
    FROM due_lines d LEFT JOIN receipts r ON r.id=d.id GROUP BY d.po_id,d.vendor_id,d.id,d.qty,d.delivery_date
  )
  SELECT v.id::text AS key, v.code AS vendor, v.name, count(DISTINCT s.po_id)::text AS orders,
    count(*)::text AS due_lines, count(*) FILTER(WHERE s.on_time)::text AS on_time,
    round(100.0 * count(*) FILTER(WHERE s.on_time)/count(*),2)::text AS on_time_pct,
    sum(s.received_lots)::text AS received_lots, sum(s.rejected_lots)::text AS rejected_lots,
    round(100.0 * sum(s.rejected_lots)/nullif(sum(s.received_lots),0),2)::text AS rejected_pct
  FROM scored s JOIN master.vendors v ON v.id=s.vendor_id GROUP BY v.id ORDER BY v.code`;

const deliveryQuantities = (companyId: string, to: string) => sql`
  SELECT dl.order_line_id, dl.qty, dates.shipped
  FROM sales.delivery_orders d JOIN sales.delivery_lines dl ON dl.delivery_id=d.id
  JOIN LATERAL (
    SELECT min(m.movement_date) AS shipped FROM inv.stock_movements m
    WHERE m.company_id=d.company_id AND m.ref_doc_type='DELIVERY_ORDER' AND m.ref_doc_id=d.id AND m.movement_type='DISPATCH'
  ) dates ON dates.shipped<=${to}::date
  WHERE d.company_id=${companyId}::bigint AND d.status='DISPATCHED'`;

export const orderBook = ({ companyId, from, to }: Scope) => sql`
  WITH shipped AS (SELECT order_line_id, sum(qty) AS qty FROM (${deliveryQuantities(companyId,to)}) d GROUP BY order_line_id)
  SELECT l.id::text AS key, o.id::text AS source_id, o.doc_no AS source, o.order_date::text AS ordered,
    o.requested_delivery_date::text AS due, c.code AS customer, i.code AS item, u.code AS unit, o.status,
    l.qty::text AS quantity, coalesce(s.qty,0)::text AS delivered, (l.qty-coalesce(s.qty,0))::text AS outstanding,
    o.currency, round((l.qty-coalesce(s.qty,0))*l.unit_price,2)::text AS open_value
  FROM sales.sales_orders o JOIN sales.sales_order_lines l ON l.order_id=o.id
  JOIN master.customers c ON c.id=o.customer_id JOIN master.items i ON i.id=l.item_id JOIN master.uoms u ON u.id=l.uom_id
  LEFT JOIN shipped s ON s.order_line_id=l.id
  WHERE o.company_id=${companyId}::bigint AND o.order_date BETWEEN ${from}::date AND ${to}::date
    AND o.status NOT IN ('DRAFT','CANCELLED','CLOSED') AND l.qty>coalesce(s.qty,0)
  ORDER BY o.order_date,o.id,l.line_no`;

export const otif = ({ companyId, from, to }: Scope) => sql`
  WITH expected AS MATERIALIZED (
    SELECT o.id,o.doc_no,o.requested_delivery_date,o.customer_id,l.id AS line_id,l.qty
    FROM sales.sales_orders o JOIN sales.sales_order_lines l ON l.order_id=o.id
    WHERE o.company_id=${companyId}::bigint AND o.requested_delivery_date BETWEEN ${from}::date AND ${to}::date
      AND o.status NOT IN ('DRAFT','CANCELLED','ON_CREDIT_HOLD')
  ), shipments AS (${deliveryQuantities(companyId,to)}), checks AS (
    SELECT e.id,e.doc_no,e.requested_delivery_date,e.customer_id,e.line_id,
      coalesce(sum(s.qty) FILTER(WHERE s.shipped<=e.requested_delivery_date),0)>=e.qty AS on_time_in_full,
      coalesce(sum(s.qty),0)>=e.qty AS complete
    FROM expected e LEFT JOIN shipments s ON s.order_line_id=e.line_id
    GROUP BY e.id,e.doc_no,e.requested_delivery_date,e.customer_id,e.line_id,e.qty
  )
  SELECT s.id::text AS key, s.id::text AS source_id, s.doc_no AS source, s.requested_delivery_date::text AS due,
    c.code AS customer, count(*)::text AS lines, count(*) FILTER(WHERE s.on_time_in_full)::text AS complete_on_time,
    CASE WHEN bool_and(s.on_time_in_full) THEN 'On time in full'
      WHEN bool_and(s.complete) THEN 'Late' ELSE 'Incomplete' END AS result
  FROM checks s JOIN master.customers c ON c.id=s.customer_id
  GROUP BY s.id,s.doc_no,s.requested_delivery_date,c.code ORDER BY s.requested_delivery_date,s.id`;

export const batchPlanActual = ({ companyId, from, to }: Scope) => sql`
  SELECT p.id::text AS key, p.id::text AS source_id, p.batch_no AS source, p.planned_date::text AS planned,
    i.code AS product, p.status, u.code AS unit, p.batch_size::text AS plan_qty,
    o.qty::text AS actual_qty, o.theoretical_qty::text AS expected_output,
    (o.qty-o.theoretical_qty)::text AS variance_qty, o.yield_pct::text AS yield_pct, o.mfg_date::text AS manufactured
  FROM prod.production_orders p JOIN master.products pr ON pr.id=p.product_id
  JOIN master.items i ON i.id=pr.item_id JOIN master.uoms u ON u.id=p.batch_uom_id
  LEFT JOIN prod.production_outputs o ON o.order_id=p.id AND o.status='VERIFIED' AND o.mfg_date<=${to}::date
  WHERE p.company_id=${companyId}::bigint AND p.planned_date BETWEEN ${from}::date AND ${to}::date AND p.status<>'CANCELLED'
  ORDER BY p.planned_date,p.id`;
