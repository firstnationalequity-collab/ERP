import { DashboardLotsQuery, DashboardQuery, NumberLookup } from '@albert/shared';
import { findNumbers } from './trace.service';
import { Router } from 'express';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { dashboardLots, dashboardSlowStock, managementDashboard } from './dashboard.service';
import { z } from 'zod';

export const dashboardRouter = Router();
dashboardRouter.get('/search', asyncHandler(async (req, res) => {
  res.json(await findNumbers(authOf(req), NumberLookup.parse(req.query).q));
}));
const DASHBOARD = requireAnyPermission('dash.ceo.view', 'dash.department.view');
const SlowStockQuery = z.object({ page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25) }).strict();
dashboardRouter.get('/slow-stock', DASHBOARD, requirePermission('inv.stock.view'), asyncHandler(async (req, res) => {
  const { page, pageSize } = SlowStockQuery.parse(req.query);
  res.json(await dashboardSlowStock(authOf(req), page, pageSize));
}));
dashboardRouter.get('/lots', DASHBOARD, requirePermission('inv.stock.view'), asyncHandler(async (req, res) => {
  res.json(await dashboardLots(authOf(req), DashboardLotsQuery.parse(req.query)));
}));
dashboardRouter.get('/', DASHBOARD, asyncHandler(async (req, res) => {
  res.json(await managementDashboard(authOf(req), DashboardQuery.parse(req.query)));
}));
