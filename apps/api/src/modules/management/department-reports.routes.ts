import { Router } from 'express';
import { DepartmentReportQuery, departmentReports } from '@albert/shared';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { requirePermission } from '../../core/rbac/require-permission';
import { departmentReport } from './department-reports.service';

export const departmentReportsRouter = Router();
for (const { id, permission } of departmentReports) {
  departmentReportsRouter.get(`/${id}`, requirePermission(permission), asyncHandler(async (req, res) => {
    res.json(await departmentReport(authOf(req), id, DepartmentReportQuery.parse(req.query)));
  }));
}
