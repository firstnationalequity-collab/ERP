import { z } from 'zod';
import { Incoterm } from '../../enums';
import type { RfqStatus } from '../../enums';
import { decimalString, unitRate } from '../master/masters';

const id = z.string().regex(/^[1-9][0-9]{0,18}$/);
const date = z.string().date();
export const CreateRfqRequest = z.object({
  prId: id,
  lines: z.array(z.object({ prLineId: id, qty: decimalString(14, 4, 'Quantity').refine((v) => /[1-9]/.test(v)) }).strict()).min(1).max(999),
  vendorIds: z.array(id).min(2, 'Invite at least two vendors').max(50),
}).strict();
export type CreateRfqRequest = z.infer<typeof CreateRfqRequest>;
export const RecordRfqOffer = z.object({
  quoteNo: z.string().trim().min(1).max(100), quoteDate: date,
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/), deliveryDate: date.nullable(),
  prices: z.record(id, unitRate('Unit price').refine((v) => /[1-9]/.test(v), 'Price must be positive')),
}).strict();
export type RecordRfqOffer = z.infer<typeof RecordRfqOffer>;
export const AwardRfqRequest = z.object({ offerId: id, poDate: date, incoterm: z.enum(Incoterm).nullable().optional() }).strict();
export type AwardRfqRequest = z.infer<typeof AwardRfqRequest>;

export interface RfqSummary {
  id: string; docNo: string; prId: string; prDocNo: string; requestDate: string; status: RfqStatus;
  waiverReason: string | null; poId: string | null; selectedOfferId: string | null;
}
export interface RfqLineDto { prLineId: string; itemId: string; qty: string; }
export interface RfqOfferDto {
  id: string; vendorId: string; vendorName: string;
  quoteNo: string | null; quoteDate: string | null; currency: string | null; deliveryDate: string | null;
  prices: Record<string, string> | null; total: string | null; totalPkr: string | null;
}
export interface RfqDto extends RfqSummary { lines: RfqLineDto[]; offers: RfqOfferDto[]; minValue: string | null; }
