// /api/v1/sales/* — mounted behind authenticate + requireCurrentPassword (app.ts). M5 tasks 3, 4.
// Reads need sales.view; each write declares its key. Status changes are action endpoints
// (POST /:id/submit | /send | /accept | /lost | /revise), never PATCH; PATCH replaces a DRAFT only.
// Approval of a submitted quotation happens in the approvals inbox (/core/approvals/:id/approve).
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  CancelDeliveryRequest,
  CreateDeliveryRequest,
  DispatchDeliveryRequest,
  PickDeliveryRequest,
  ReceiveReturnRequest,
  CreateQuotationRequest,
  CreateSalesOrderRequest,
  FormulaCostQuery,
  QuotationListQuery,
  QuotationReasonRequest,
  SalesOrderCancelRequest,
  SalesOrderListQuery,
  UpdateQuotationRequest,
  UpdateSalesOrderRequest,
} from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as quotations from './quotations.service';
import { CreateEnquiry, EnquiryQuery } from '@albert/shared';
import * as enquiries from './enquiries.service';
import * as orders from './orders.service';
import * as deliveries from './deliveries.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('sales.view');
const MANAGE = requirePermission('sales.quotation.manage');
const once = idempotent({ required: false });

export const salesRouter = Router();
const r = salesRouter;

r.get('/enquiries', VIEW, asyncHandler(async (req, res) => {
  res.json(await enquiries.listEnquiries(authOf(req), EnquiryQuery.parse(req.query)));
}));
r.get('/enquiries/:id', VIEW, asyncHandler(async (req, res) => {
  res.json(await enquiries.getEnquiry(authOf(req), idOf(req)));
}));
r.post('/enquiries', MANAGE, asyncHandler(async (req, res) => {
  res.status(201).json(await enquiries.createEnquiry(authOf(req), CreateEnquiry.parse(req.body)));
}));
r.post('/enquiries/:id/cancel', MANAGE, asyncHandler(async (req, res) => {
  res.json(await enquiries.cancelEnquiry(authOf(req), idOf(req), QuotationReasonRequest.parse(req.body).reason));
}));

// ---------------------------------------------------------------- quotations (sales.quotation.manage; approval in the inbox)
r.get('/quotations', VIEW, asyncHandler(async (req, res) => { res.json(await quotations.listQuotations(authOf(req), QuotationListQuery.parse(req.query))); }));
r.get('/quotations/:id', VIEW, asyncHandler(async (req, res) => { res.json(await quotations.getQuotation(authOf(req), idOf(req))); }));
r.post('/quotations', MANAGE, asyncHandler(async (req, res) => {
  res.status(201).json(await quotations.createQuotation(authOf(req), CreateQuotationRequest.parse(req.body)));
}));
r.patch('/quotations/:id', MANAGE, asyncHandler(async (req, res) => {
  res.json(await quotations.updateQuotation(authOf(req), idOf(req), UpdateQuotationRequest.parse(req.body)));
}));
r.post('/quotations/:id/submit', MANAGE, once, asyncHandler(async (req, res) => { res.json(await quotations.submitQuotation(authOf(req), idOf(req))); }));
r.post('/quotations/:id/send', MANAGE, once, asyncHandler(async (req, res) => { res.json(await quotations.sendQuotation(authOf(req), idOf(req))); }));
r.post('/quotations/:id/accept', MANAGE, once, asyncHandler(async (req, res) => { res.json(await quotations.acceptQuotation(authOf(req), idOf(req))); }));
r.post('/quotations/:id/lost', MANAGE, once, asyncHandler(async (req, res) => {
  res.json(await quotations.loseQuotation(authOf(req), idOf(req), QuotationReasonRequest.parse(req.body).reason));
}));
// A change to an APPROVED / SENT quotation: a new DRAFT version.
r.post('/quotations/:id/revise', MANAGE, once, asyncHandler(async (req, res) => {
  res.status(201).json(await quotations.reviseQuotation(authOf(req), idOf(req), QuotationReasonRequest.parse(req.body).reason));
}));
// Formula cost of a product unit, to pre-fill a cost sheet (read-only).
r.get('/formula-cost', MANAGE, asyncHandler(async (req, res) => { res.json(await quotations.formulaCost(authOf(req), FormulaCostQuery.parse(req.query))); }));

// ---------------------------------------------------------------- sales orders (sales.order.manage; credit hold released in the approvals inbox)
const ORDERS = requirePermission('sales.order.manage');
r.get('/orders', VIEW, asyncHandler(async (req, res) => { res.json(await orders.listSalesOrders(authOf(req), SalesOrderListQuery.parse(req.query))); }));
r.get('/orders/:id', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getSalesOrder(authOf(req), idOf(req))); }));
r.get('/orders/:id/credit-exposure', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getCreditExposure(authOf(req), idOf(req))); }));
r.post('/orders', ORDERS, asyncHandler(async (req, res) => {
  res.status(201).json(await orders.createSalesOrder(authOf(req), CreateSalesOrderRequest.parse(req.body)));
}));
r.patch('/orders/:id', ORDERS, asyncHandler(async (req, res) => {
  res.json(await orders.updateSalesOrder(authOf(req), idOf(req), UpdateSalesOrderRequest.parse(req.body)));
}));
// Confirm runs the credit check: CONFIRMED, or ON_CREDIT_HOLD waiting for the Finance Manager.
r.post('/orders/:id/confirm', ORDERS, once, asyncHandler(async (req, res) => { res.json(await orders.confirmSalesOrder(authOf(req), idOf(req))); }));
r.post('/orders/:id/cancel', ORDERS, once, asyncHandler(async (req, res) => {
  res.json(await orders.cancelSalesOrder(authOf(req), idOf(req), SalesOrderCancelRequest.parse(req.body).reason));
}));

const DeliverySearch = z.object({ search: z.string().trim().max(80).optional(), dispatched: z.literal('true').optional() });
const FG_VIEW = requirePermission(deliveries.DELIVERY_VIEW);
const FG_MANAGE = requirePermission(deliveries.DELIVERY_MANAGE);
const DISPATCH = requirePermission(deliveries.DISPATCH);
const posting = idempotent();
r.get('/delivery-sources', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.deliverySources(authOf(req), DeliverySearch.parse(req.query).search));
}));
r.get('/delivery-sources/:id', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.deliverySource(authOf(req), idOf(req)));
}));
r.get('/deliveries', FG_VIEW, asyncHandler(async (req, res) => {
  const { search, dispatched } = DeliverySearch.parse(req.query);
  res.json(await deliveries.listDeliveries(authOf(req), search, dispatched === 'true'));
}));
r.get('/deliveries/:id', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.getDelivery(authOf(req), idOf(req)));
}));
r.post('/deliveries', FG_MANAGE, asyncHandler(async (req, res) => {
  res.status(201).json(await deliveries.createDelivery(authOf(req), CreateDeliveryRequest.parse(req.body)));
}));
r.get('/deliveries/:id/pick-proposal', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.proposedPicks(authOf(req), idOf(req)));
}));
r.post('/deliveries/:id/pick', FG_MANAGE, asyncHandler(async (req, res) => {
  res.json(await deliveries.pickDelivery(authOf(req), idOf(req), PickDeliveryRequest.parse(req.body)));
}));
r.post('/deliveries/:id/cancel', FG_MANAGE, asyncHandler(async (req, res) => {
  res.json(await deliveries.cancelDelivery(authOf(req), idOf(req), CancelDeliveryRequest.parse(req.body).reason));
}));
r.post('/deliveries/:id/dispatch', DISPATCH, posting, asyncHandler(async (req, res) => {
  res.json(await deliveries.dispatchDelivery(authOf(req), idOf(req), DispatchDeliveryRequest.parse(req.body), {
    ip: req.ip ?? null, userAgent: req.get('user-agent') ?? null,
  }));
}));
r.get('/deliveries/:id/note/pdf', FG_VIEW, asyncHandler(async (req, res) => {
  const { bytes, fileName } = await deliveries.deliveryNote(authOf(req), idOf(req));
  res.attachment(fileName).type('application/pdf').send(bytes);
}));
r.post('/deliveries/:id/proof', DISPATCH, asyncHandler(async (req, res) => {
  res.json(await deliveries.openDeliveryProof(authOf(req), idOf(req)));
}));
r.get('/return-locations', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.returnLocations(authOf(req)));
}));
r.get('/returns', FG_VIEW, asyncHandler(async (req, res) => {
  res.json(await deliveries.listReturns(authOf(req)));
}));
r.post('/deliveries/:id/returns', FG_MANAGE, posting, asyncHandler(async (req, res) => {
  res.status(201).json(await deliveries.receiveReturn(authOf(req), idOf(req), ReceiveReturnRequest.parse(req.body)));
}));
