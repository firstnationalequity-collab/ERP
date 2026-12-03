import { Router } from 'express';
import { TrackingQuery } from '@albert/shared';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { addDays, companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { requireAnyPermission } from '../../core/rbac/require-permission';
import { trackingRows } from './tracking.repo';

export const trackingRouter = Router();
trackingRouter.get('/', requireAnyPermission('purch.view', 'sales.view'), asyncHandler(async (req, res) => {
  const auth = authOf(req);
  const query = TrackingQuery.parse(req.query);
  const has = (key: 'purch.view' | 'sales.view' | 'fin.view' | 'fg.view') => auth.permissions.has(key);
  const canSee = query.view === 'procurement' ? has('purch.view') : has('sales.view') && (has('fg.view') || has('fin.view'));
  if (!canSee) throw new AppError('FORBIDDEN', 'You do not have permission to view this tracking report');
  const to = query.to ?? companyToday();
  const from = query.from ?? addDays(to, -89);
  if (from > to) throw new AppError('VALIDATION_FAILED', 'Start date must precede the end date');
  res.json(await trackingRows(auth.companyId, has('fin.view'), { ...query, from, to }));
}));
