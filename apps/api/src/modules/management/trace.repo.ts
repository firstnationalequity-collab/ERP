import { sql } from 'drizzle-orm';
import type { LookupKind, LotSummary, NumberMatch, TraceGraph, TraceTarget } from '@albert/shared';
import { db } from '../../db/client';

export async function findNumbers(companyId: string, term: string, kinds: readonly LookupKind[]): Promise<NumberMatch[]> {
  if (kinds.length === 0) return [];
  const exact = term.toLowerCase();
  const prefix = exact.replace(/[\\%_]/g, '\\$&') + '%';
  const allowed = sql.join(kinds.map((kind) => sql`${kind}`), sql`,`);
  return (await db.execute<{ kind: LookupKind; id: string; number: string }>(sql`
    SELECT kind,id,number FROM core.number_lookup(${companyId}::bigint,${prefix},${exact},ARRAY[${allowed}]::text[])`)).rows;
}

export async function graph(companyId: string, target: TraceTarget, date: string) {
  const { rows } = await db.execute<{ data: TraceGraph | null }>(sql`
    SELECT core.trace_graph(${companyId}::bigint,${target.kind},${target.id}::bigint,${date}::date) AS data`);
  return rows[0]?.data;
}

export async function lotSummary(companyId: string, id: string) {
  const { rows } = await db.execute<{ data: LotSummary | null }>(sql`SELECT core.trace_lot(${companyId}::bigint,${id}::bigint) AS data`);
  return rows[0]?.data;
}
