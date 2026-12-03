import type { DashboardLotsQuery, PermissionKey } from '@albert/shared';
import type { AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import * as repo from './dashboard.repo';

const permissions: Partial<Record<string, PermissionKey>> = {
  sales: 'sales.view', ar: 'fin.report.view', ap: 'purch.view', cash: 'fin.report.view', credit: 'sales.view',
  inventory: 'inv.stock.view', production: 'prod.view', qc: 'qc.view', qa: 'qa.view',
  approvals: 'core.approval.inbox', alerts: 'fin.view', allApprovals: 'dash.ceo.view',
};

export function managementDashboard(auth: AuthContext) {
  const has = (key: PermissionKey) => auth.permissions.has(key);
  const panels = Object.entries(permissions).filter(([, permission]) => permission && has(permission)).map(([panel]) => panel);
  if (has('fin.view') && !panels.includes('ap')) panels.push('ap');
  if (has('fin.report.view') && has('inv.stock.view')) panels.push('inventoryCost');
  if (has('fin.view')) panels.push('periods');
  return repo.dashboard(auth.companyId, auth.userId, companyToday(), panels);
}

export function dashboardLots(auth: AuthContext, query: DashboardLotsQuery) {
  return repo.dashboardLots(auth.companyId, companyToday(), auth.permissions.has('fin.report.view'), query);
}
