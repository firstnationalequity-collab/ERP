import { sql } from 'drizzle-orm';
import type { BatchReleaseChecks } from '@albert/shared';
import type { Queryable, Tx } from '../../db/client';
import { batchReleases } from '../../db/schema/qa';

export async function batchReleaseChecks(q: Queryable, orderId: string, actorId: string): Promise<BatchReleaseChecks> {
  const { rows } = await q.execute<{ checks: BatchReleaseChecks }>(sql`SELECT qa.batch_release_checks(${orderId}::bigint, ${actorId}::bigint) AS checks`);
  return rows[0]!.checks;
}

export async function insertBatchDecision(tx: Tx, decision: typeof batchReleases.$inferInsert): Promise<void> {
  await tx.insert(batchReleases).values(decision);
}
