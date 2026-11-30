// /api/v1/sales/* — mounted behind authenticate + requireCurrentPassword (app.ts). M5 task 3.
// Reads need sales.view; each write declares its key. Status changes are action endpoints
// (POST /:id/submit | /send | /accept | /lost | /revise), never PATCH; PATCH replaces a DRAFT only.
// Approval of a submitted quotation happens in the approvals inbox (/core/approvals/:id/approve).
import { Router, type Request } from 'express';
import { z } from 'zod';
import { CreateQuotationRequest, FormulaCostQuery, QuotationListQuery, QuotationReasonRequest, UpdateQuotationRequest } from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as quotations from './quotations.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('sales.view');
const MANAGE = requirePermission('sales.quotation.manage');
const once = idempotent({ required: false });

export const salesRouter = Router();
const r = salesRouter;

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
