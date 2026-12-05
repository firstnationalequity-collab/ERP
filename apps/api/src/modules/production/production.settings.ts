// Production settings (core.settings; registered once at start-up).
import { z } from 'zod';
import type { Queryable } from '../../db/client';
import { getSetting, registerSetting } from '../../core/settings/app-settings.service';

/**
 * Owner 2026-12-03 (core enhancement 2 answer): once a material line's extra issues (this one included) exceed this
 * per cent of the line's planned quantity, the extra issue names an OPEN deviation of the batch. Mirrored in the
 * database by prod.extra_issue_deviation_pct (0077).
 */
export const EXTRA_ISSUE_DEVIATION_PCT = 'prod.extra_issue.deviation_pct';
registerSetting({
  key: EXTRA_ISSUE_DEVIATION_PCT, group: 'PRODUCTION', type: 'PERCENT', gmp: true,
  description: "Extra issues above this per cent of a material line's planned quantity need an OPEN deviation of the batch (0–100)",
  schema: z.number().min(0).max(100),
  defaultValue: 5,
});
export const extraIssueDeviationPct = (q: Queryable, companyId: string) => getSetting<number>(q, companyId, EXTRA_ISSUE_DEVIATION_PCT);

/**
 * Owner 2026-12-04 (PRD-06): printed packaging reconciles (issued = used + destroyed + returned) within this per cent
 * of the issued quantity; outside it an OPEN deviation of the batch is named. Default 0 (exact; agent default, PENDING
 * OWNER). Mirrored in the database by prod.packaging_tolerance_pct (0098).
 */
export const PACKAGING_TOLERANCE_PCT = 'prod.packaging.tolerance_pct';
registerSetting({
  key: PACKAGING_TOLERANCE_PCT, group: 'PRODUCTION', type: 'PERCENT', gmp: true,
  description: 'Printed packaging reconciles within this per cent of the issued quantity; outside it an OPEN deviation of the batch is named (0–100)',
  schema: z.number().min(0).max(100),
  defaultValue: 0,
});
export const packagingTolerancePct = (q: Queryable, companyId: string) => getSetting<number>(q, companyId, PACKAGING_TOLERANCE_PCT);

/**
 * Planning (0107, PLN-03): a planned batch starts this many days before the FG it makes is first needed, and its
 * materials are needed on that start day. Default 14 (agent default, PENDING OWNER).
 */
export const MRP_LEAD_DAYS = 'prod.mrp.lead_days';
registerSetting({
  key: MRP_LEAD_DAYS,
  group: 'PRODUCTION',
  type: 'DAYS',
  description: 'Planning: days a planned batch starts before its FG is first needed; its materials are needed that day (0–365)',
  schema: z.number().int().min(0).max(365),
  defaultValue: 14,
});
export const mrpLeadDays = (q: Queryable, companyId: string) => getSetting<number>(q, companyId, MRP_LEAD_DAYS);
