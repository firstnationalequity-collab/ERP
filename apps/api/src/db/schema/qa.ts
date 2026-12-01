// Drizzle description of the `qa` schema. Source of truth: src/db/migrations/0042_expired_lots_lot_move_keys.sql.
import { sql } from 'drizzle-orm';
import { pgSchema, text } from 'drizzle-orm/pg-core';
import type { DeviationCategory, DeviationStatus, QaRejectCategory } from '@albert/shared';
import { auditColumns, bigintString, companyId, identityId, tstz } from './columns';

export const qa = pgSchema('qa');

export const deviations = qa.table('deviations', {
  id: identityId(),
  companyId: companyId(),
  docNo: text('doc_no').notNull(),
  orderId: bigintString('order_id').notNull(),
  lotId: bigintString('lot_id'),
  stageId: bigintString('stage_id'),
  category: text('category').$type<DeviationCategory>().notNull(),
  description: text('description').notNull(),
  impactAssessment: text('impact_assessment'),
  capa: text('capa'),
  conclusion: text('conclusion'),
  closedBy: bigintString('closed_by'),
  closedAt: tstz('closed_at'),
  closeEsignId: bigintString('close_esign_id'),
  status: text('status').$type<DeviationStatus>().notNull(),
  ...auditColumns(),
});

/** 0042: insert-only; the QA Manager's rejection of an FG / return lot (EXPIRED → REJECTED; M7 adds HOLD). */
export const lotRejections = qa.table('lot_rejections', {
  id: identityId(),
  companyId: companyId(),
  lotId: bigintString('lot_id').notNull(),
  fromStatus: text('from_status').$type<'EXPIRED' | 'UNDER_TEST' | 'HOLD'>().notNull(),
  reasonCategory: text('reason_category').$type<QaRejectCategory>().notNull(),
  description: text('description'),
  reason: text('reason').notNull(),
  esignId: bigintString('esign_id').notNull(),
  decidedBy: bigintString('decided_by').notNull().default(sql`core.current_user_id()`),
  decidedAt: tstz('decided_at').notNull().defaultNow(),
  ...auditColumns(),
});

export const batchReleases = qa.table('batch_releases', {
  id: identityId(),
  companyId: companyId(),
  orderId: bigintString('order_id').notNull(),
  lotId: bigintString('lot_id').notNull(),
  decision: text('decision').$type<'RELEASED_FOR_SALE' | 'REJECTED'>().notNull(),
  esignId: bigintString('esign_id').notNull(),
  txId: bigintString('tx_id').notNull().default(sql`txid_current()`),
  ...auditColumns(),
});
