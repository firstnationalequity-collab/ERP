import { sql } from 'drizzle-orm';
import type { TrackingQuery, TrackingRow } from '@albert/shared';
import { db } from '../../db/client';

export async function trackingRows(companyId: string, finance: boolean, query: TrackingQuery & { from: string; to: string }) {
  const dateRange = sql`${companyId}::bigint,${query.from}::date,${query.to}::date`;
  const source = query.view === 'procurement'
    ? sql`SELECT *, NULL::text AS unbilled_qty FROM core.procurement_tracking(${dateRange})`
    : sql`SELECT * FROM core.sales_tracking(${dateRange},${query.view === 'uninvoiced'},${finance})`;
  const term = query.search?.toLowerCase() ?? '';
  const status = query.status?.toUpperCase() ?? '';
  const { rows } = await db.execute<{ result: { items: TrackingRow[]; total: number } }>(sql`
    WITH filtered AS MATERIALIZED (
      SELECT * FROM (${source}) AS detail WHERE
        (${term}='' OR strpos(lower(concat_ws(' ',party,item)),${term})>0 OR EXISTS (
          SELECT FROM jsonb_each(stages) s WHERE strpos(lower(s.value->>'number'),${term})>0
        )) AND (${status}='' OR EXISTS (SELECT FROM jsonb_each(stages) s WHERE s.value->>'status'=${status}))
    ), page AS (
      SELECT * FROM filtered ORDER BY report_date DESC,row_key
      LIMIT ${query.pageSize} OFFSET ${(query.page-1)*query.pageSize}
    )
    SELECT jsonb_build_object('total',(SELECT count(*) FROM filtered),'items',coalesce(
      jsonb_agg(jsonb_build_object('id',row_key,'date',report_date,'party',party,'item',item,
        'stages',stages,'unbilledQty',unbilled_qty) ORDER BY report_date DESC,row_key), '[]'::jsonb)) AS result FROM page`);
  return { ...rows[0]!.result, page: query.page, pageSize: query.pageSize };
}
