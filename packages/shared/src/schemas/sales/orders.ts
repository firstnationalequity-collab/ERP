// Sales orders with a credit check on confirm (/api/v1/sales/orders). M5 task 4; 0049.
// Prices are never typed: each line takes its ACCEPTED quotation line's price or the price list price on the order
// date. Status changes are action endpoints (confirm, cancel); the credit hold is released in the approvals inbox.
// Money, quantities and rates travel as decimal strings, never JS numbers (rule 10).
import { z } from 'zod';
import type { SalesOrderStatus } from '../../enums';
import { decimalString } from '../master/masters';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD');
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const qty = decimalString(14, 4, 'Quantity').refine((v) => /[1-9]/.test(v), 'Quantity must be above zero');
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code');

/** A line: from a quotation (quotationLineId) or priced from the price list on the order date. */
const line = z
  .object({ itemId: id, uomId: id, qty, quotationLineId: id.nullable().optional(), notes: optText(500) })
  .strict();

const fields = {
  customerId: id,
  /** An ACCEPTED quotation of the customer (latest version, valid today); its lines carry their prices over. */
  quotationId: id.nullable().optional(),
  currency: currency.default('PKR'),
  customerPoRef: optText(60),
  requestedDeliveryDate: isoDate.nullable().optional(),
  notes: optText(1000),
  lines: z.array(line).min(1, 'Add at least one line').max(999),
};

export const CreateSalesOrderRequest = z.object(fields).strict();
export type CreateSalesOrderRequest = z.infer<typeof CreateSalesOrderRequest>;
/** Replaces the whole DRAFT. */
export const UpdateSalesOrderRequest = CreateSalesOrderRequest;
export type UpdateSalesOrderRequest = CreateSalesOrderRequest;

export const SalesOrderCancelRequest = z.object({ reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500) }).strict();
export type SalesOrderCancelRequest = z.infer<typeof SalesOrderCancelRequest>;

export const SalesOrderListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
  status: z.string().trim().max(30).optional(),
  customerId: id.optional(),
});
export type SalesOrderListQuery = z.infer<typeof SalesOrderListQuery>;

// ---------------------------------------------------------------- responses

export type PriceSource = 'QUOTATION' | 'PRICE_LIST';

export interface SalesOrderLineDto {
  id: string;
  lineNo: number;
  itemId: string;
  itemCode: string;
  itemName: string;
  uomId: string;
  uomCode: string;
  qty: string;
  unitPrice: string;
  priceSource: PriceSource;
  quotationLineId: string | null;
  priceListId: string | null;
  priceListCode: string | null;
  lineAmount: string;
  dispatchedQty: string;
  notes: string | null;
}

/** One credit check (made on every confirm): exposure = open AR + unbilled confirmed orders + this order (PKR). */
export interface CreditCheckDto {
  id: string;
  checkedOn: string;
  creditLimit: string;
  openAr: string;
  unbilledOrders: string;
  orderAmount: string;
  exposure: string;
  excess: string;
  result: 'PASS' | 'HOLD';
  /** CONFIRM: made on confirm; RELEASE: made when the Finance Manager released the hold (owner 30-11-2026, 0050). */
  kind: 'CONFIRM' | 'RELEASE';
  /** The customer's other ON_CREDIT_HOLD orders (PKR) and the exposure if all were released; null before 0050. */
  otherHeldAmount: string | null;
  exposureAllReleased: string | null;
  checkedBy: string;
  checkedByName: string;
}

/** Another order of the customer waiting on credit hold (amount in PKR at its confirm rate). */
export interface HeldOrderDto {
  id: string;
  docNo: string;
  orderDate: string;
  currency: string;
  totalAmount: string;
  amountPkr: string;
}

/**
 * The credit-hold release screen (owner 30-11-2026): today's figures for releasing this order, the customer's other
 * ON_CREDIT_HOLD orders and the exposure if all of them were released.
 */
export interface CreditExposureDto {
  orderId: string;
  asOf: string;
  creditLimit: string;
  openAr: string;
  unbilledOrders: string;
  orderAmount: string;
  /** Exposure if this order is released. */
  exposure: string;
  excess: string;
  otherHeld: HeldOrderDto[];
  otherHeldAmount: string;
  /** Exposure if this and every other held order were released. */
  exposureAllReleased: string;
  excessAllReleased: string;
}

export interface SalesOrderDto {
  id: string;
  docNo: string;
  customerId: string;
  customerCode: string;
  customerName: string;
  quotationId: string | null;
  quotationDocNo: string | null;
  orderDate: string;
  currency: string;
  exchangeRate: string;
  rateDate: string | null;
  customerPoRef: string | null;
  requestedDeliveryDate: string | null;
  notes: string | null;
  totalAmount: string;
  invoicedAmount: string;
  paidAmount: string;
  status: SalesOrderStatus;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  confirmedBy: string | null;
  confirmedAt: string | null;
  /** The approval of the credit hold (SO_CREDIT), if any. */
  approvalId: string | null;
  /** The latest credit check. */
  creditCheck: CreditCheckDto | null;
  lines: SalesOrderLineDto[];
}
