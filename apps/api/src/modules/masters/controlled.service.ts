// Controlled substances: annual quotas (API-06, owner 2026-12-05; 0109). An item is controlled when
// master.items.is_controlled; the QA Manager (qa.controlled.manage) keeps one quota per item and calendar year, in the
// item's base UoM, with the authority's quota / permit reference. The database re-checks the key and the item.
// Exported reads (controlledItems, quotasFor) let procurement and inventory use them without reading master tables.
import { and, asc, desc, eq, inArray, type SQL } from 'drizzle-orm';
import type {
  ControlledItemDto,
  ControlledQuotaDto,
  ControlledQuotaQuery,
  CreateControlledQuotaRequest,
  PermissionKey,
  UpdateControlledQuotaRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable } from '../../db/client';
import { controlledQuotas, items, uoms } from '../../db/schema/masters';
import { AppError } from '../../core/errors';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';

export const QUOTA_KEY: PermissionKey = 'qa.controlled.manage';

function need(auth: AuthContext): void {
  if (!auth.permissions.has(QUOTA_KEY)) throw new AppError('FORBIDDEN', `Controlled-substance quotas are kept by the QA Manager (${QUOTA_KEY})`);
}

const itemColumns = { id: items.id, code: items.code, name: items.name, type: items.type, uom: uoms.code };

/** Controlled items (all, or those among `ids`), with their base unit. */
export async function controlledItems(q: Queryable, companyId: string, ids?: string[]): Promise<ControlledItemDto[]> {
  if (ids && ids.length === 0) return [];
  const where: SQL[] = [eq(items.companyId, companyId), eq(items.isControlled, true)];
  if (ids) where.push(inArray(items.id, ids));
  return q.select(itemColumns).from(items).innerJoin(uoms, eq(uoms.id, items.baseUomId)).where(and(...where)).orderBy(asc(items.code));
}

/** Quota per item for one calendar year (missing item = no quota). */
export async function quotasFor(q: Queryable, companyId: string, itemIds: string[], year: number): Promise<Map<string, { qty: string; authorityRef: string }>> {
  if (itemIds.length === 0) return new Map();
  const rows = await q.select({ itemId: controlledQuotas.itemId, qty: controlledQuotas.quotaQty, authorityRef: controlledQuotas.authorityRef })
    .from(controlledQuotas)
    .where(and(eq(controlledQuotas.companyId, companyId), eq(controlledQuotas.quotaYear, year), inArray(controlledQuotas.itemId, itemIds)));
  return new Map(rows.map((r) => [r.itemId, { qty: r.qty, authorityRef: r.authorityRef }]));
}

async function quotaRows(q: Queryable, companyId: string, where: SQL[]): Promise<ControlledQuotaDto[]> {
  const rows = await q
    .select({
      id: controlledQuotas.id, itemId: controlledQuotas.itemId, itemCode: items.code, itemName: items.name, uom: uoms.code,
      quotaYear: controlledQuotas.quotaYear, quotaQty: controlledQuotas.quotaQty, authorityRef: controlledQuotas.authorityRef,
      notes: controlledQuotas.notes, updatedBy: controlledQuotas.updatedBy, updatedAt: controlledQuotas.updatedAt,
    })
    .from(controlledQuotas)
    .innerJoin(items, eq(items.id, controlledQuotas.itemId))
    .innerJoin(uoms, eq(uoms.id, items.baseUomId))
    .where(and(eq(controlledQuotas.companyId, companyId), ...where))
    .orderBy(desc(controlledQuotas.quotaYear), asc(items.code));
  const names = await userNames(q, rows.map((r) => r.updatedBy));
  return rows.map((r) => ({ ...r, updatedBy: names.get(r.updatedBy) ?? '', updatedAt: r.updatedAt.toISOString() }));
}

export const listControlledItems = (auth: AuthContext) => controlledItems(db, auth.companyId);

export function listQuotas(auth: AuthContext, query: ControlledQuotaQuery): Promise<ControlledQuotaDto[]> {
  const where: SQL[] = [];
  if (query.year) where.push(eq(controlledQuotas.quotaYear, query.year));
  if (query.itemId) where.push(eq(controlledQuotas.itemId, query.itemId));
  return quotaRows(db, auth.companyId, where);
}

async function getQuota(q: Queryable, auth: AuthContext, id: string): Promise<ControlledQuotaDto> {
  const [row] = await quotaRows(q, auth.companyId, [eq(controlledQuotas.id, id)]);
  if (!row) throw new AppError('NOT_FOUND', 'Quota not found');
  return row;
}

export async function createQuota(auth: AuthContext, input: CreateControlledQuotaRequest): Promise<ControlledQuotaDto> {
  need(auth);
  const id = await withTransaction(txContext(auth, `controlled-substance quota ${input.quotaYear}: ${input.authorityRef}`), async (tx) => {
    if ((await controlledItems(tx, auth.companyId, [input.itemId])).length === 0) {
      throw new AppError('VALIDATION_FAILED', 'Quotas are kept for controlled items only (item flagged controlled)', { field: 'itemId' });
    }
    if ((await quotasFor(tx, auth.companyId, [input.itemId], input.quotaYear)).size > 0) {
      throw new AppError('ALREADY_EXISTS', `The item already has a quota for ${input.quotaYear}; change it instead`);
    }
    const [row] = await tx.insert(controlledQuotas).values({
      itemId: input.itemId, quotaYear: input.quotaYear, quotaQty: input.quotaQty, authorityRef: input.authorityRef.trim(), notes: input.notes?.trim() || null,
    }).returning({ id: controlledQuotas.id });
    return row!.id;
  });
  return getQuota(db, auth, id);
}

/** A quota amended by the authority: quantity, reference and notes change (audit trail keeps the old values). */
export async function updateQuota(auth: AuthContext, id: string, input: UpdateControlledQuotaRequest): Promise<ControlledQuotaDto> {
  need(auth);
  await withTransaction(txContext(auth, `change controlled-substance quota: ${input.authorityRef}`), async (tx) => {
    const [row] = await tx.select({ id: controlledQuotas.id }).from(controlledQuotas)
      .where(and(eq(controlledQuotas.companyId, auth.companyId), eq(controlledQuotas.id, id))).for('update');
    if (!row) throw new AppError('NOT_FOUND', 'Quota not found');
    await tx.update(controlledQuotas).set({ quotaQty: input.quotaQty, authorityRef: input.authorityRef.trim(), notes: input.notes?.trim() || null })
      .where(eq(controlledQuotas.id, id));
  });
  return getQuota(db, auth, id);
}
