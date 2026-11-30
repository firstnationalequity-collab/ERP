// Drizzle description of the `qa` schema. Source of truth: src/db/migrations/0042_expired_lots_lot_move_keys.sql.
import { sql } from 'drizzle-orm';
import { pgSchema, text } from 'drizzle-orm/pg-core';
import type { QaRejectCategory } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const qa = pgSchema('qa');

/** 0042: insert-only; the QA Manager's rejection of an FG / return lot (EXPIRED → REJECTED; M7 adds HOLD). */
export const lotRejections = qa.table('lot_rejections', {
  id: identityId(),
  companyId: companyId(),
  lotId: bigintString('lot_id').notNull(),
  fromStatus: text('from_status').$type<'EXPIRED'>().notNull(),
  reasonCategory: text('reason_category').$type<QaRejectCategory>().notNull(),
  description: text('description'),
  reason: text('reason').notNull(),
  esignId: bigintString('esign_id').notNull(),
  decidedBy: bigintString('decided_by').notNull().default(sql`core.current_user_id()`),
  decidedAt: tstz('decided_at').notNull().defaultNow(),
  ...auditColumns(),
});
