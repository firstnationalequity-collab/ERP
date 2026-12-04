import { z } from 'zod';

export const PartyContactInput = z.object({
  name: z.string().trim().min(1).max(120),
  designation: z.string().trim().min(1).max(100).nullable().optional(),
  phone: z.string().trim().min(1).max(40).nullable().optional(),
  email: z.string().trim().email().max(254).nullable().optional(),
  isPrimary: z.boolean(),
}).strict();
export type PartyContactInput = z.infer<typeof PartyContactInput>;
export type PartyContactKind = 'customers' | 'vendors';
export interface PartyContactDto {
  id: string; name: string; designation: string | null; phone: string | null; email: string | null; isPrimary: boolean;
}
