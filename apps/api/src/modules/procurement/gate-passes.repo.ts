import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { grns, inwardGatePasses, purchaseOrders } from '../../db/schema/purch';

export async function findGatePass(q: Queryable, companyId: string, id: string, lock = false) {
  const query = q.select().from(inwardGatePasses)
    .where(and(eq(inwardGatePasses.companyId, companyId), eq(inwardGatePasses.id, id)));
  const [row] = await (lock ? query.for('update') : query);
  return row;
}

export async function insertGatePass(tx: Tx, values: typeof inwardGatePasses.$inferInsert) {
  const [row] = await tx.insert(inwardGatePasses).values(values).returning({ id: inwardGatePasses.id });
  return row!.id;
}

export async function gatePasses(q: Queryable, companyId: string, options: { id?: string; search?: string; page?: number; overdueHours?: number; openOnly?: boolean }) {
  const openGrn = and(eq(grns.igpId, inwardGatePasses.id), or(eq(grns.status, 'DRAFT'), eq(grns.status, 'POSTED')));
  const filters = and(eq(inwardGatePasses.companyId, companyId),
    options.id ? eq(inwardGatePasses.id, options.id) : undefined,
    options.search ? sql`strpos(lower(${inwardGatePasses.docNo}), lower(${options.search})) > 0` : undefined,
    options.openOnly || options.overdueHours ? isNull(grns.id) : undefined,
    options.overdueHours ? sql`${inwardGatePasses.timeIn} <= now() - make_interval(hours => ${options.overdueHours}::integer)` : undefined);
  return q.select({ gate: inwardGatePasses, poDocNo: purchaseOrders.docNo, grnId: grns.id, total: sql<string>`count(*) over()` })
    .from(inwardGatePasses).innerJoin(purchaseOrders, eq(purchaseOrders.id, inwardGatePasses.poId))
    .leftJoin(grns, openGrn).where(filters).orderBy(desc(inwardGatePasses.timeIn), desc(inwardGatePasses.id))
    .limit(25).offset(((options.page ?? 1) - 1) * 25);
}
