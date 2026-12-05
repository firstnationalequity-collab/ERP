import { z } from 'zod';
import { registerSetting } from '../../core/settings/app-settings.service';

registerSetting({
  key: 'inv.alert.near_expiry_days', group: 'QUALITY', type: 'DAYS',
  description: 'Days ahead to show inventory near expiry on the dashboard',
  schema: z.number().int().min(1).max(730),
  defaultValue: 90,
});
registerSetting({
  key: 'inv.alert.slow_moving_days', group: 'SYSTEM', type: 'DAYS',
  description: 'Days without a physical movement before stock is slow-moving',
  schema: z.number().int().min(1).max(730),
  defaultValue: 90,
});
