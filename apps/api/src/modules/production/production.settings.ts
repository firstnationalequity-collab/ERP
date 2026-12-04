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
  key: EXTRA_ISSUE_DEVIATION_PCT,
  description: "Extra issues above this per cent of a material line's planned quantity need an OPEN deviation of the batch (0–100)",
  schema: z.number().min(0).max(100),
  defaultValue: 5,
});
export const extraIssueDeviationPct = (q: Queryable, companyId: string) => getSetting<number>(q, companyId, EXTRA_ISSUE_DEVIATION_PCT);
