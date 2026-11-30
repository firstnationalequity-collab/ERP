// /api/v1/qa — QA lot decisions (0042, owner 2026-11-30). M7 adds deviations, batch release, hold / lift.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { QaLotListQuery, QaRejectLotRequest } from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf, requestMeta } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as lots from './lots.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('qa.view');
const once = idempotent({ required: false });

export const qaRouter = Router();
const r = qaRouter;

// The QA Manager rejects an EXPIRED FG / return lot with an e-signature (qa.lot.reject_fg), reason category EXPIRED.
r.get('/lots/expired', VIEW, asyncHandler(async (req, res) => { res.json(await lots.listExpiredLots(authOf(req), QaLotListQuery.parse(req.query))); }));
r.get('/lots/:id', VIEW, asyncHandler(async (req, res) => { res.json(await lots.getQaLot(authOf(req), idOf(req))); }));
r.post('/lots/:id/reject', requirePermission(lots.QA_REJECT_KEY), once, asyncHandler(async (req, res) => {
  res.json(await lots.rejectExpiredLot(authOf(req), idOf(req), QaRejectLotRequest.parse(req.body), requestMeta(req)));
}));
