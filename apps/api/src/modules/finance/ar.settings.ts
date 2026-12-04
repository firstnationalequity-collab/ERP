import { z } from 'zod';
import { registerSetting } from '../../core/settings/app-settings.service';

export const CREDIT_THRESHOLD = 'fin.credit_note_threshold';
export const TOLL_MARGIN = 'fin.toll_material_margin_pct';
export const COMPANY_NTN = 'company.ntn';
export const COMPANY_STRN = 'company.strn';

registerSetting({ key: CREDIT_THRESHOLD, group: 'FINANCE', type: 'PKR', description: 'Credit note PKR amount above which Finance Manager approval is required',
  schema: z.coerce.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/), defaultValue: '0' });
registerSetting({ key: TOLL_MARGIN, group: 'FINANCE', type: 'PERCENT', description: 'Percentage margin on Albert-supplied toll material cost',
  schema: z.coerce.string().regex(/^(?:0|[1-9]\d{0,4})(\.\d{1,4})?$/), defaultValue: '0' });
registerSetting({ key: COMPANY_NTN, group: 'FINANCE', type: 'TEXT', description: 'Company NTN printed on sales invoices', schema: z.string().trim().max(40), defaultValue: '' });
registerSetting({ key: COMPANY_STRN, group: 'FINANCE', type: 'TEXT', description: 'Company STRN printed on sales invoices', schema: z.string().trim().max(40), defaultValue: '' });
