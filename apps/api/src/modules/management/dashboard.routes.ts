import { DashboardLotsQuery, DashboardQuery, NumberLookup } from '@albert/shared';
import { findNumbers } from './trace.service';
import { Router } from 'express';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { dashboardLots, managementDashboard } from './dashboard.service';

export const dashboardRouter = Router();
dashboardRouter.get('/search', asyncHandler(async (req, res) => {
  res.json(await findNumbers(authOf(req), NumberLookup.parse(req.query).q));
}));
const DASHBOARD = requireAnyPermission('dash.ceo.view', 'dash.department.view');
dashboardRouter.get('/lots', DASHBOARD, requirePermission('inv.stock.view'), asyncHandler(async (req, res) => {
  res.json(await dashboardLots(authOf(req), DashboardLotsQuery.parse(req.query)));
}));
dashboardRouter.get('/', DASHBOARD, asyncHandler(async (req, res) => {
  res.json(await managementDashboard(authOf(req), DashboardQuery.parse(req.query)));
}));
