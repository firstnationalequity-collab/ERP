import type { DashboardLotsQuery, DashboardQuery, PermissionKey } from '@albert/shared';
import type { AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import * as repo from './dashboard.repo';
import { db } from '../../db/client';
import { gatePassOverdueHours } from '../procurement/procurement.settings';
import './inventory-alerts.settings';

const permissions: Partial<Record<string, PermissionKey>> = {
  sales: 'sales.view', ar: 'fin.report.view', ap: 'purch.view', cash: 'fin.report.view', credit: 'sales.view',
  inventory: 'inv.stock.view', production: 'prod.view', qc: 'qc.view', qa: 'qa.view',
  approvals: 'core.approval.inbox', alerts: 'fin.view', allApprovals: 'dash.ceo.view', ledgerTiles: 'fin.report.view',
};

export async function managementDashboard(auth: AuthContext, filters: DashboardQuery) {
  const has = (key: PermissionKey) => auth.permissions.has(key);
  const panels = Object.entries(permissions).filter(([, permission]) => permission && has(permission)).map(([panel]) => panel);
  if (has('fin.view') && !panels.includes('ap')) panels.push('ap');
  if (has('fin.report.view') && has('inv.stock.view')) panels.push('inventoryCost');
  if (has('fin.view')) panels.push('periods');
  if (has('purch.view') || has('fin.view')) panels.push('vendors');
  const today = companyToday();
  const to = filters.to ?? today;
  const from = filters.from ?? `${to.slice(0, 7)}-01`;
  if (from > to) throw new AppError('VALIDATION_FAILED', 'The start date is after the end date');
  if (has('purch.view')) panels.push('gatePasses');
  const hours = panels.includes('gatePasses') ? await gatePassOverdueHours(db, auth.companyId) : 24;
  return repo.dashboard(auth.companyId, auth.userId, today, panels, from, to, hours);
}

export function dashboardLots(auth: AuthContext, query: DashboardLotsQuery) {
  return repo.dashboardLots(auth.companyId, companyToday(), auth.permissions.has('fin.report.view'), query);
}

export function dashboardSlowStock(auth: AuthContext, page: number, pageSize: number) {
  return repo.slowStock(auth.companyId, companyToday(), page, pageSize);
}
