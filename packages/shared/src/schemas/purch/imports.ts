import { z } from 'zod';
import type { ImportStatus } from '../../enums';

const text = (max: number) => z.string().trim().min(1).max(max);
const date = z.string().date();
export const CreateImportRecord = z.object({
  poId: z.string().regex(/^[1-9]\d{0,17}$/), proformaNo: text(100), proformaDate: date,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/).refine((value) => /[1-9]/.test(value)),
}).strict();
export const ImportMovement = z.discriminatedUnion('action', [
  z.object({ action: z.literal('sail'), billOfLading: text(100), vessel: text(100), etd: date, eta: date }).strict(),
  z.object({ action: z.literal('arrive'), arrivedOn: date }).strict(),
  z.object({ action: z.literal('file-customs'), gdNo: text(100), filedOn: date, customsAgent: text(120) }).strict(),
  z.object({ action: z.literal('clear-customs'), clearedOn: date }).strict(),
]);
export type CreateImportRecord = z.infer<typeof CreateImportRecord>;
export type ImportMovement = z.infer<typeof ImportMovement>;
export interface ImportRecordDto {
  id: string; docNo: string; poId: string; poDocNo: string; currency: string;
  proformaNo: string; proformaDate: string; amount: string; status: ImportStatus;
  billOfLading: string | null; vessel: string | null; etd: string | null; eta: string | null; arrivedOn: string | null;
  gdNo: string | null; filedOn: string | null; customsAgent: string | null; clearedOn: string | null;
}
