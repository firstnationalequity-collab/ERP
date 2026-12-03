import { sql } from 'drizzle-orm';
import { db } from '../../db/client';
import type { DashboardLot, DashboardLotsQuery, ManagementDashboard, Page } from '@albert/shared';

export async function dashboard(companyId: string, userId: string, date: string, panels: string[], from: string, to: string, gateHours: number): Promise<ManagementDashboard> {
  const allowed = sql.join(panels.map((panel) => sql`${panel}`), sql`,`);
  const { rows } = await db.execute<{ result: ManagementDashboard }>(sql`
    SELECT core.management_dashboard(${companyId}::bigint,${userId}::bigint,${date}::date,ARRAY[${allowed}]::text[],
      ${from}::date,${to}::date,${gateHours}::integer) AS result`);
  return rows[0]!.result;
}

export async function dashboardLots(company: string, date: string, withCost: boolean, query: DashboardLotsQuery): Promise<Page<DashboardLot>> {
  const { kind, page, pageSize } = query;
  const { rows } = await db.execute<{ result: Pick<Page<DashboardLot>, 'total' | 'items'> }>(sql`
    SELECT core.dashboard_lots(${company}::bigint,${date}::date,${kind},${withCost},${pageSize}::int,${(page-1)*pageSize}::int) AS result`);
  return { ...rows[0]!.result, page, pageSize };
}
