// /api/v1/prod/* — mounted behind authenticate + requireCurrentPassword (app.ts). M6.
// Reads need prod.view; each write declares its key. Status changes are action endpoints, never PATCH;
// PATCH changes a PLANNED batch only.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { CreateProductionOrderRequest, ProductionOrderCancelRequest, ProductionOrderListQuery, UpdateProductionOrderRequest } from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as orders from './orders.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('prod.view');
const PLAN = requirePermission('prod.order.manage');
const once = idempotent({ required: false });

export const productionRouter = Router();
const r = productionRouter;

// ---------------------------------------------------------------- production orders (Planner, prod.order.manage)
r.get('/orders', VIEW, asyncHandler(async (req, res) => { res.json(await orders.listProductionOrders(authOf(req), ProductionOrderListQuery.parse(req.query))); }));
r.get('/orders/:id', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getProductionOrder(authOf(req), idOf(req))); }));
r.get('/orders/:id/release-check', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getReleaseCheck(authOf(req), idOf(req))); }));
r.get('/orders/:id/requirement', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getRequirement(authOf(req), idOf(req))); }));
r.post('/orders', PLAN, asyncHandler(async (req, res) => {
  res.status(201).json(await orders.createProductionOrder(authOf(req), CreateProductionOrderRequest.parse(req.body)));
}));
r.patch('/orders/:id', PLAN, asyncHandler(async (req, res) => {
  res.json(await orders.updateProductionOrder(authOf(req), idOf(req), UpdateProductionOrderRequest.parse(req.body)));
}));
// Release reserves the lot plan (FEFO, potency-adjusted); refused with the release check's first problem.
r.post('/orders/:id/release', PLAN, once, asyncHandler(async (req, res) => { res.json(await orders.releaseProductionOrder(authOf(req), idOf(req))); }));
r.post('/orders/:id/cancel', PLAN, once, asyncHandler(async (req, res) => {
  res.json(await orders.cancelProductionOrder(authOf(req), idOf(req), ProductionOrderCancelRequest.parse(req.body).reason));
}));
