// Inventory settings (core.settings; registered once at start-up). Core enhancement 4 (0078).
import { z } from 'zod';
import type { Queryable } from '../../db/client';
import { getSetting, registerSetting } from '../../core/settings/app-settings.service';

/**
 * ABC classes for cycle-count sheets (agent default, PENDING OWNER): items ranked by own-stock value; A = the items
 * making the first A per cent of the total value, B = up to the B per cent, C = the rest.
 */
export const ABC_A_PCT = 'inv.abc.a_pct';
export const ABC_B_PCT = 'inv.abc.b_pct';
registerSetting({ key: ABC_A_PCT, group: 'SYSTEM', type: 'PERCENT', description: 'Cycle counts: class A = items making the first this per cent of own-stock value (1–99)', schema: z.number().min(1).max(99), defaultValue: 80 });
registerSetting({ key: ABC_B_PCT, group: 'SYSTEM', type: 'PERCENT', description: 'Cycle counts: class B = items up to this per cent of own-stock value, above class A (2–100)', schema: z.number().min(2).max(100), defaultValue: 95 });

export async function abcThresholds(q: Queryable, companyId: string): Promise<{ aPct: number; bPct: number }> {
  const aPct = await getSetting<number>(q, companyId, ABC_A_PCT);
  const bPct = Math.max(await getSetting<number>(q, companyId, ABC_B_PCT), aPct);
  return { aPct, bPct };
}
