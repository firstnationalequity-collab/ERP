import { z } from 'zod';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^[1-9]\d{0,17}$/);
const date = z.string().date();
const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const qty = z.string().regex(/^(0|[1-9]\d{0,13})(\.\d{1,4})?$/).refine((value) => /[1-9]/.test(value));
const positive = amount.refine((value) => /[1-9]/.test(value));
const reason = z.string().trim().min(3).max(500);
export const CreateArInvoice = z.object({ customerId: id, date, deliveryLineIds: z.array(id).min(1).max(250) }).strict();
export const CreateArCredit = z.object({ invoiceId: id, date, reason, lines: z.array(z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('RETURN'), invoiceLineId: id, returnReceiptId: id, qty }).strict(),
  z.object({ kind: z.literal('PRICE'), invoiceLineId: id, amount: positive }).strict(),
])).min(1).max(250) }).strict();
export const CreateArReceipt = z.object({
  customerId: id, date, bankAccountId: id, bankReference: z.string().trim().min(1).max(100),
  amount: positive, whtAmount: amount.default('0'),
  allocations: z.array(z.object({ invoiceId: id, amount: positive }).strict()).max(250),
}).strict();
export const ArReverse = z.object({ signature: ESignRequest }).strict();
export const ArCancel = z.object({ reason }).strict();
export const ArReportQuery = z.object({ customerId: id.optional(), asOf: date.optional() });
export type CreateArInvoice = z.infer<typeof CreateArInvoice>;
export type CreateArCredit = z.infer<typeof CreateArCredit>;
export type CreateArReceipt = z.infer<typeof CreateArReceipt>;
export type ArReportQuery = z.infer<typeof ArReportQuery>;
