// Controlled-substance quotas on purchases (API-06, owner 2026-12-05; 0109). Per item and calendar year:
//   received    = posted GRN lines dated in the year;
//   open orders = ordered − received on POs dated in the year, PENDING_APPROVAL / APPROVED / PARTIALLY_RECEIVED.
// A PO is refused at submit and at approval when received + other open orders + this PO > quota; a GRN at posting
// when received + this GRN > quota; no quota for the year refuses both. The database runs the same checks
// (purch.guard_controlled_po / _grn on purch.controlled_position).
import { Decimal } from 'decimal.js';
import { sql } from 'drizzle-orm';
import type { ControlledQuotaReportRow } from '@albert/shared';
import { db, type Queryable } from '../../db/client';
import { AppError } from '../../core/errors';
import type { AuthContext } from '../../core/auth/auth.service';
import { controlledItems, quotasFor } from '../masters/controlled.service';

const D = (v: Decimal.Value) => new Decimal(v);
const q4 = (v: Decimal.Value) => D(v).toFixed(4);

/** Received and open-order quantities of items in a year (the same figures as purch.controlled_position). */
async function positions(q: Queryable, companyId: string, itemIds: string[], year: number, excludePoId: string | null) {
  if (itemIds.length === 0) return new Map<string, { received: string; openOrders: string }>();
  const { rows } = await q.execute<{ itemId: string; received: string; openOrders: string }>(sql`
    SELECT i.id::text AS "itemId", p.received::text AS received, p.open_po::text AS "openOrders"
      FROM unnest(${`{${itemIds.join(',')}}`}::bigint[]) AS i(id)
      CROSS JOIN LATERAL purch.controlled_position(${companyId}::bigint, i.id, ${year}::int, ${excludePoId}::bigint) p`);
  return new Map(rows.map((r) => [r.itemId, { received: r.received, openOrders: r.openOrders }]));
}

async function lineQuantities(q: Queryable, table: 'po' | 'grn', docId: string) {
  const { rows } = await q.execute<{ itemId: string; qty: string }>(table === 'po'
    ? sql`SELECT item_id::text AS "itemId", sum(qty)::text AS qty FROM purch.po_lines WHERE po_id = ${docId} GROUP BY item_id`
    : sql`SELECT item_id::text AS "itemId", sum(qty)::text AS qty FROM purch.grn_lines WHERE grn_id = ${docId} GROUP BY item_id`);
  return rows;
}

async function assertWithinQuota(q: Queryable, companyId: string, kind: 'po' | 'grn', docId: string, date: string): Promise<void> {
  const lines = await lineQuantities(q, kind, docId);
  const controlled = await controlledItems(q, companyId, lines.map((l) => l.itemId));
  if (controlled.length === 0) return;
  const year = Number(date.slice(0, 4));
  const ids = controlled.map((c) => c.id);
  const [quotas, used] = await Promise.all([quotasFor(q, companyId, ids, year), positions(q, companyId, ids, year, kind === 'po' ? docId : null)]);
  for (const item of controlled) {
    const quota = quotas.get(item.id);
    if (!quota) {
      throw new AppError('CONTROLLED_QUOTA_MISSING', `${item.code} is a controlled substance with no quota for ${year}; QA records the authority's quota first`, { itemId: item.id, year });
    }
    const qty = lines.find((l) => l.itemId === item.id)!.qty;
    const u = used.get(item.id)!;
    const committed = D(u.received).plus(kind === 'po' ? u.openOrders : 0);
    const remaining = D(quota.qty).minus(committed);
    if (D(qty).gt(remaining)) {
      throw new AppError('CONTROLLED_QUOTA_EXCEEDED',
        `${item.code}: ${q4(qty)} ${item.uom} exceeds the ${year} quota remaining ${q4(Decimal.max(remaining, 0))} ${item.uom} (quota ${q4(quota.qty)}, received ${q4(u.received)}${kind === 'po' ? `, open orders ${q4(u.openOrders)}` : ''})`,
        { itemId: item.id, year, quota: q4(quota.qty), received: q4(u.received), openOrders: q4(u.openOrders), requested: q4(qty), remaining: q4(remaining) });
    }
  }
}

/** At PO submit and approval. */
export const assertPoWithinQuota = (q: Queryable, companyId: string, po: { id: string; poDate: string }) => assertWithinQuota(q, companyId, 'po', po.id, po.poDate);
/** At GRN posting. */
export const assertGrnWithinQuota = (q: Queryable, companyId: string, grn: { id: string; grnDate: string }) => assertWithinQuota(q, companyId, 'grn', grn.id, grn.grnDate);

/** Quota report: every controlled item for the year, with or without a quota. */
export async function quotaReport(auth: AuthContext, year: number): Promise<ControlledQuotaReportRow[]> {
  const items = await controlledItems(db, auth.companyId);
  const ids = items.map((i) => i.id);
  const [quotas, used] = await Promise.all([quotasFor(db, auth.companyId, ids, year), positions(db, auth.companyId, ids, year, null)]);
  return items.map((item) => {
    const quota = quotas.get(item.id);
    const u = used.get(item.id) ?? { received: '0', openOrders: '0' };
    const remaining = quota ? D(quota.qty).minus(u.received).minus(u.openOrders) : null;
    return {
      itemId: item.id, itemCode: item.code, itemName: item.name, uom: item.uom, quotaYear: year,
      quotaQty: quota ? q4(quota.qty) : null, authorityRef: quota?.authorityRef ?? null,
      received: q4(u.received), openOrders: q4(u.openOrders),
      remaining: remaining ? q4(remaining) : null,
      usedPct: quota ? D(u.received).plus(u.openOrders).div(quota.qty).times(100).toFixed(2) : null,
    };
  });
}
