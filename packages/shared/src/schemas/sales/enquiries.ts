import { z } from 'zod';
import { EnquiryStatus } from '../../enums';

const id = z.string().regex(/^[1-9][0-9]*$/);
export const CreateEnquiry = z.object({
  customerId: id, itemId: id, uomId: id,
  strength: z.string().trim().min(1).max(100),
  pack: z.string().trim().min(1).max(100),
  qty: z.string().regex(/^\d{1,14}(\.\d{1,4})?$/).refine((value) => /[1-9]/.test(value), 'Quantity must be positive'),
}).strict();
export type CreateEnquiry = z.infer<typeof CreateEnquiry>;
export const EnquiryQuery = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(100).optional(),
  status: z.enum(EnquiryStatus).optional(),
});
export type EnquiryQuery = z.infer<typeof EnquiryQuery>;
export interface EnquiryDto extends CreateEnquiry {
  id: string;
  docNo: string;
  status: EnquiryStatus;
  quotationId: string | null;
  customerName: string;
  productName: string;
}
