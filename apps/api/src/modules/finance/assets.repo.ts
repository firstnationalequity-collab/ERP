// Queries of fixed assets, categories and depreciation runs (0091). Journals only through engines/posting.
import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../db/client';
import { accounts, assetCategories, depreciationLines, depreciationRuns, fixedAssets } from '../../db/schema/fin';

export type AssetCategoryRow = typeof assetCategories.$inferSelect;
export type FixedAssetRow = typeof fixedAssets.$inferSelect;
export type DepreciationRunRow = typeof depreciationRuns.$inferSelect;
export type DepreciationLineRow = typeof depreciationLines.$inferSelect;

// ---------------------------------------------------------------- categories

export async function listCategories(q: Queryable, companyId: string): Promise<AssetCategoryRow[]> {
  return q.select().from(assetCategories).where(eq(assetCategories.companyId, companyId)).orderBy(asc(assetCategories.code));
}

export async function findCategory(q: Queryable, companyId: string, id: string, lock = false): Promise<AssetCategoryRow | undefined> {
  const query = q.select().from(assetCategories).where(and(eq(assetCategories.companyId, companyId), eq(assetCategories.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function insertCategory(tx: Tx, values: typeof assetCategories.$inferInsert): Promise<AssetCategoryRow> {
  const [row] = await tx.insert(assetCategories).values(values).returning();
  if (!row) throw new Error('asset category insert returned no row');
  return row;
}

export async function updateCategory(tx: Tx, id: string, values: Partial<typeof assetCategories.$inferInsert>): Promise<void> {
  await tx.update(assetCategories).set(values).where(eq(assetCategories.id, id));
}

/** Categories with an ACTIVE or DISPOSED asset. */
export async function categoriesInUse(q: Queryable, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await q
    .selectDistinct({ id: fixedAssets.categoryId })
    .from(fixedAssets)
    .where(and(inArray(fixedAssets.categoryId, ids), inArray(fixedAssets.status, ['ACTIVE', 'DISPOSED'])));
  return new Set(rows.map((r) => r.id));
}

export async function accountCodes(q: Queryable, ids: string[]): Promise<Map<string, { code: string; name: string }>> {
  if (ids.length === 0) return new Map();
  const rows = await q.select({ id: accounts.id, code: accounts.code, name: accounts.name }).from(accounts).where(inArray(accounts.id, [...new Set(ids)]));
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
}

// ---------------------------------------------------------------- assets

export async function insertAsset(tx: Tx, values: typeof fixedAssets.$inferInsert): Promise<FixedAssetRow> {
  const [row] = await tx.insert(fixedAssets).values(values).returning();
  if (!row) throw new Error('fixed asset insert returned no row');
  return row;
}

export async function updateAsset(tx: Tx, id: string, values: Partial<typeof fixedAssets.$inferInsert>): Promise<void> {
  await tx.update(fixedAssets).set(values).where(eq(fixedAssets.id, id));
}

export async function findAsset(q: Queryable, companyId: string, id: string, lock = false): Promise<FixedAssetRow | undefined> {
  const query = q.select().from(fixedAssets).where(and(eq(fixedAssets.companyId, companyId), eq(fixedAssets.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function listAssets(q: Queryable, companyId: string, f: { status?: string; categoryId?: string; search?: string }, limit: number, offset: number) {
  const where = and(
    eq(fixedAssets.companyId, companyId),
    f.status ? eq(fixedAssets.status, f.status as FixedAssetRow['status']) : undefined,
    f.categoryId ? eq(fixedAssets.categoryId, f.categoryId) : undefined,
    f.search
      ? or(ilike(fixedAssets.docNo, `%${f.search}%`), ilike(fixedAssets.name, `%${f.search}%`), ilike(fixedAssets.serialNo, `%${f.search}%`), ilike(fixedAssets.location, `%${f.search}%`))
      : undefined,
  );
  const rows = await q.select().from(fixedAssets).where(where).orderBy(desc(fixedAssets.id)).limit(limit).offset(offset);
  const [total] = await q.select({ n: sql<number>`count(*)::int` }).from(fixedAssets).where(where);
  return { rows, total: total?.n ?? 0 };
}

/** Every asset of the company in the given statuses, oldest first (runs and reports). */
export async function assetsIn(q: Queryable, companyId: string, statuses: FixedAssetRow['status'][], lock = false): Promise<FixedAssetRow[]> {
  const query = q
    .select()
    .from(fixedAssets)
    .where(and(eq(fixedAssets.companyId, companyId), inArray(fixedAssets.status, statuses)))
    .orderBy(asc(fixedAssets.id));
  return lock ? query.for('update') : query;
}

// ---------------------------------------------------------------- depreciation

export async function insertRun(tx: Tx, values: typeof depreciationRuns.$inferInsert): Promise<DepreciationRunRow> {
  const [row] = await tx.insert(depreciationRuns).values(values).returning();
  if (!row) throw new Error('depreciation run insert returned no row');
  return row;
}

export async function updateRun(tx: Tx, id: string, values: Partial<typeof depreciationRuns.$inferInsert>): Promise<void> {
  await tx.update(depreciationRuns).set(values).where(eq(depreciationRuns.id, id));
}

export async function insertLines(tx: Tx, values: (typeof depreciationLines.$inferInsert)[]): Promise<void> {
  for (let i = 0; i < values.length; i += 500) await tx.insert(depreciationLines).values(values.slice(i, i + 500));
}

export async function findRun(q: Queryable, companyId: string, id: string, lock = false): Promise<DepreciationRunRow | undefined> {
  const query = q.select().from(depreciationRuns).where(and(eq(depreciationRuns.companyId, companyId), eq(depreciationRuns.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

export async function postedRunOfMonth(q: Queryable, companyId: string, month: string): Promise<DepreciationRunRow | undefined> {
  const [row] = await q
    .select()
    .from(depreciationRuns)
    .where(and(eq(depreciationRuns.companyId, companyId), eq(depreciationRuns.periodMonth, month), eq(depreciationRuns.status, 'POSTED')));
  return row;
}

export async function latestPostedRun(q: Queryable, companyId: string): Promise<DepreciationRunRow | undefined> {
  const [row] = await q
    .select()
    .from(depreciationRuns)
    .where(and(eq(depreciationRuns.companyId, companyId), eq(depreciationRuns.status, 'POSTED')))
    .orderBy(desc(depreciationRuns.periodMonth))
    .limit(1);
  return row;
}

export async function listRuns(q: Queryable, companyId: string, f: { status?: string }, limit: number, offset: number) {
  const where = and(eq(depreciationRuns.companyId, companyId), f.status ? eq(depreciationRuns.status, f.status as DepreciationRunRow['status']) : undefined);
  const rows = await q.select().from(depreciationRuns).where(where).orderBy(desc(depreciationRuns.periodMonth), desc(depreciationRuns.id)).limit(limit).offset(offset);
  const [total] = await q.select({ n: sql<number>`count(*)::int` }).from(depreciationRuns).where(where);
  return { rows, total: total?.n ?? 0 };
}

/** Lines of the given runs. */
export async function linesOfRuns(q: Queryable, runIds: string[]): Promise<DepreciationLineRow[]> {
  if (runIds.length === 0) return [];
  return q.select().from(depreciationLines).where(inArray(depreciationLines.runId, runIds)).orderBy(asc(depreciationLines.month), asc(depreciationLines.assetId));
}

/** Lines of the given assets, with their run's status. */
export async function linesOfAssets(q: Queryable, assetIds: string[]) {
  if (assetIds.length === 0) return [];
  return q
    .select({
      assetId: depreciationLines.assetId,
      runId: depreciationLines.runId,
      month: depreciationLines.month,
      amount: depreciationLines.amount,
      runStatus: depreciationRuns.status,
      runDate: depreciationRuns.runDate,
    })
    .from(depreciationLines)
    .innerJoin(depreciationRuns, eq(depreciationRuns.id, depreciationLines.runId))
    .where(inArray(depreciationLines.assetId, assetIds))
    .orderBy(asc(depreciationLines.month));
}
