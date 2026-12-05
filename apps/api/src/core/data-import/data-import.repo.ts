import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { DataImportKind } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { dataImportChecks, dataImportRuns } from '../../db/schema/core';

export interface ImportFile { kind: DataImportKind; sha256: string; rowCount: number; openingDate?: string }
export async function checkImport(tx: Tx, file: ImportFile) {
  const [row] = await tx.insert(dataImportChecks).values(file).returning({ id: dataImportChecks.id });
  return row!.id;
}
export async function findCheck(tx: Tx, companyId: string, userId: string, checkId: string, file: ImportFile) {
  return (await tx.select({ id: dataImportChecks.id }).from(dataImportChecks).where(and(
    eq(dataImportChecks.id, checkId), eq(dataImportChecks.companyId, companyId), eq(dataImportChecks.createdBy, userId),
    eq(dataImportChecks.kind, file.kind), eq(dataImportChecks.sha256, file.sha256), eq(dataImportChecks.rowCount, file.rowCount),
    sql`${dataImportChecks.openingDate} IS NOT DISTINCT FROM ${file.openingDate ?? null}::date`,
    gt(dataImportChecks.createdAt, sql`now() - interval '1 hour'`),
  )))[0];
}
export async function alreadyImported(q: Queryable, companyId: string, sha256: string) {
  return (await q.select({ id: dataImportRuns.id }).from(dataImportRuns)
    .where(and(eq(dataImportRuns.companyId, companyId), eq(dataImportRuns.sha256, sha256))))[0];
}
export async function insertImport(tx: Tx, file: ImportFile & { fileName: string; checkId: string; openingDate?: string }) {
  return (await tx.insert(dataImportRuns).values(file).onConflictDoNothing().returning())[0];
}
export function listImports(q: Queryable, companyId: string, kinds: DataImportKind[]) {
  return q.select().from(dataImportRuns).where(and(eq(dataImportRuns.companyId, companyId), inArray(dataImportRuns.kind, kinds)))
    .orderBy(desc(dataImportRuns.id)).limit(100);
}
