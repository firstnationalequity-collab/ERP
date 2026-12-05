// /api/v1/inv: stock adjustments and cycle counts (core enhancement 4; 0078). Reads need inv.stock.view; each write
// declares its key. Status changes are action endpoints, never PATCH. Posting happens on the last approval
// (core/approvals), which carries its own Idempotency-Key.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { AdjustmentListQuery, CreateCycleCountRequest, EnterCountsRequest, ReasonRequest, StockAdjustmentRequest } from '@albert/shared';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { ControlledRegisterQuery } from '@albert/shared';
import { getControlledRegister } from './controlled-register.service';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as adjustments from './adjustments.service';
import * as counts from './cycle-counts.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('inv.stock.view');
const REQUEST = requirePermission(adjustments.REQUEST_KEY);
const COUNT = requirePermission(counts.COUNT_KEY);
const once = idempotent({ required: false });

export const inventoryRouter = Router();
const r = inventoryRouter;

r.get('/lot-stock', VIEW, asyncHandler(async (req, res) => {
  res.json(await adjustments.lotStockLookup(authOf(req), z.object({ search: z.string().max(60).default('') }).parse(req.query).search));
}));

r.get('/adjustments', VIEW, asyncHandler(async (req, res) => { res.json(await adjustments.listAdjustments(authOf(req), AdjustmentListQuery.parse(req.query))); }));
r.get('/adjustments/:id', VIEW, asyncHandler(async (req, res) => { res.json(await adjustments.getAdjustment(authOf(req), idOf(req))); }));
r.post('/adjustments', REQUEST, once, asyncHandler(async (req, res) => {
  res.status(201).json(await adjustments.createAdjustment(authOf(req), StockAdjustmentRequest.parse(req.body)));
}));
r.patch('/adjustments/:id', REQUEST, asyncHandler(async (req, res) => {
  res.json(await adjustments.updateAdjustment(authOf(req), idOf(req), StockAdjustmentRequest.parse(req.body)));
}));
r.post('/adjustments/:id/submit', REQUEST, once, asyncHandler(async (req, res) => { res.json(await adjustments.submitAdjustment(authOf(req), idOf(req))); }));
r.post('/adjustments/:id/cancel', REQUEST, once, asyncHandler(async (req, res) => {
  res.json(await adjustments.cancelAdjustment(authOf(req), idOf(req), ReasonRequest.parse(req.body).reason));
}));

r.get('/cycle-counts', VIEW, asyncHandler(async (req, res) => { res.json(await counts.listCounts(authOf(req), AdjustmentListQuery.parse(req.query))); }));
r.get('/cycle-counts/:id', VIEW, asyncHandler(async (req, res) => { res.json(await counts.getCount(authOf(req), idOf(req))); }));
r.post('/cycle-counts', REQUEST, once, asyncHandler(async (req, res) => {
  res.status(201).json(await counts.createCount(authOf(req), CreateCycleCountRequest.parse(req.body)));
}));
r.put('/cycle-counts/:id/counts', COUNT, asyncHandler(async (req, res) => {
  res.json(await counts.enterCounts(authOf(req), idOf(req), EnterCountsRequest.parse(req.body)));
}));
r.post('/cycle-counts/:id/submit', COUNT, once, asyncHandler(async (req, res) => { res.json(await counts.submitCount(authOf(req), idOf(req))); }));
r.post('/cycle-counts/:id/propose', REQUEST, once, asyncHandler(async (req, res) => { res.json(await counts.proposeAdjustment(authOf(req), idOf(req))); }));
r.post('/cycle-counts/:id/cancel', REQUEST, once, asyncHandler(async (req, res) => {
  res.json(await counts.cancelCount(authOf(req), idOf(req), ReasonRequest.parse(req.body).reason));
}));

// Controlled-substance register (API-06, 0109): from the stock ledger; stores and QA.
r.get('/controlled-register', requireAnyPermission('inv.stock.view', 'qa.view'), asyncHandler(async (req, res) => {
  res.json(await getControlledRegister(authOf(req), ControlledRegisterQuery.parse(req.query)));
}));
