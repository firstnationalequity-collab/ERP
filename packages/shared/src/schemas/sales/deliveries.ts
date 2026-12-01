import { z } from 'zod';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^[1-9]\d{0,18}$/);
const qty = z.string().regex(/^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/).refine((value) => /[1-9]/.test(value), 'Enter a positive quantity');
const reason = z.string().trim().min(3).max(500);
export const CreateDeliveryRequest = z.object({
  orderId: id,
  lines: z.array(z.object({ orderLineId: id, qty })).min(1).max(999),
});
export const PickDeliveryRequest = z.object({
  picks: z.array(z.object({ lineId: id, lotId: id, locationId: id, qty })).min(1).max(2000),
  reason: reason.optional(),
});
export const DispatchDeliveryRequest = z.object({ signature: ESignRequest });
export const CancelDeliveryRequest = z.object({ reason });
export const ReceiveReturnRequest = z.object({ pickId: id, locationId: id, qty, reason });
export type CreateDeliveryRequest = z.infer<typeof CreateDeliveryRequest>;
export type PickDeliveryRequest = z.infer<typeof PickDeliveryRequest>;
export type DispatchDeliveryRequest = z.infer<typeof DispatchDeliveryRequest>;
export type ReceiveReturnRequest = z.infer<typeof ReceiveReturnRequest>;
