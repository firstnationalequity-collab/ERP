// /api/v1/qa — QA lot decisions (0042, owner 2026-11-30). M7 adds deviations, batch release, hold / lift.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { CloseDeviationRequest, QaDecisionRequest, QaLotListQuery, QaRejectLotRequest, RaiseDeviationRequest, ReviewDeviationRequest } from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf, requestMeta } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as lots from './lots.service';
import * as deviations from './deviations.service';
import * as releases from './releases.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('qa.view');
const once = idempotent({ required: false });

export const qaRouter = Router();
const r = qaRouter;

r.get('/batches', VIEW, asyncHandler(async (req, res) => { res.json(await releases.releaseQueue(authOf(req))); }));
r.post('/batches/:id/release', requirePermission(lots.QA_RELEASE_KEY), once, asyncHandler(async (req, res) => {
  res.json(await releases.decideBatch(authOf(req), idOf(req), 'RELEASED_FOR_SALE', QaDecisionRequest.parse(req.body), requestMeta(req)));
}));
r.post('/batches/:id/reject', requirePermission(lots.QA_REJECT_KEY), once, asyncHandler(async (req, res) => {
  res.json(await releases.decideBatch(authOf(req), idOf(req), 'REJECTED', QaDecisionRequest.parse(req.body), requestMeta(req)));
}));
r.get('/return-lots', VIEW, asyncHandler(async (req, res) => { res.json(await releases.returnLotsOnHold(authOf(req))); }));
r.post('/return-lots/:id/release', requirePermission(lots.QA_RELEASE_KEY), once, asyncHandler(async (req, res) => {
  res.json(await releases.decideReturn(authOf(req), idOf(req), 'RELEASED', QaDecisionRequest.parse(req.body), requestMeta(req)));
}));
r.post('/return-lots/:id/reject', requirePermission(lots.QA_REJECT_KEY), once, asyncHandler(async (req, res) => {
  res.json(await releases.decideReturn(authOf(req), idOf(req), 'REJECTED', QaDecisionRequest.parse(req.body), requestMeta(req)));
}));

const deviationFilter = z.object({ orderId: z.string().regex(/^\d+$/).optional() });
r.get('/deviations', VIEW, asyncHandler(async (req, res) => {
  res.json(await deviations.listDeviations(authOf(req), deviationFilter.parse(req.query).orderId));
}));
r.get('/deviations/:id', VIEW, asyncHandler(async (req, res) => {
  res.json(await deviations.getDeviation(authOf(req), idOf(req)));
}));
r.post('/deviations', requirePermission(deviations.MANAGE_DEVIATION), once, asyncHandler(async (req, res) => {
  res.status(201).json(await deviations.raiseDeviation(authOf(req), RaiseDeviationRequest.parse(req.body)));
}));
r.post('/deviations/:id/review', requirePermission(deviations.MANAGE_DEVIATION), once, asyncHandler(async (req, res) => {
  res.json(await deviations.reviewDeviation(authOf(req), idOf(req), ReviewDeviationRequest.parse(req.body)));
}));
r.post('/deviations/:id/close', requirePermission(deviations.CLOSE_DEVIATION), once, asyncHandler(async (req, res) => {
  res.json(await deviations.closeDeviation(authOf(req), idOf(req), CloseDeviationRequest.parse(req.body), requestMeta(req)));
}));

// The QA Manager rejects an EXPIRED FG / return lot with an e-signature (qa.lot.reject_fg), reason category EXPIRED.
r.get('/lots/expired', VIEW, asyncHandler(async (req, res) => { res.json(await lots.listExpiredLots(authOf(req), QaLotListQuery.parse(req.query))); }));
r.get('/lots/:id', VIEW, asyncHandler(async (req, res) => { res.json(await lots.getQaLot(authOf(req), idOf(req))); }));
r.post('/lots/:id/reject', requirePermission(lots.QA_REJECT_KEY), once, asyncHandler(async (req, res) => {
  res.json(await lots.rejectExpiredLot(authOf(req), idOf(req), QaRejectLotRequest.parse(req.body), requestMeta(req)));
}));
