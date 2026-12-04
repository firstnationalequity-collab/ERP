import { z } from 'zod';
import type { PermissionKey } from '../permissions';

export const departmentReports = [
  { id: 'requisition-lead-time', title: 'Requisition-to-PO lead time', group: 'Procurement', permission: 'purch.view' },
  { id: 'vendor-performance', title: 'Vendor delivery and rejection', group: 'Procurement', permission: 'purch.view' },
  { id: 'order-book', title: 'Sales order book', group: 'Sales', permission: 'sales.view' },
  { id: 'otif', title: 'On-time in-full', group: 'Sales', permission: 'sales.view' },
  { id: 'production-plan-actual', title: 'Plan vs actual batches', group: 'Production', permission: 'prod.view' },
  { id: 'profit-by-product', title: 'Profitability by product', group: 'Finance', permission: 'fin.costing.view' },
  { id: 'profit-by-customer', title: 'Profitability by customer', group: 'Finance', permission: 'fin.costing.view' },
  { id: 'sales-tax', title: 'Sales tax statement', group: 'Finance', permission: 'fin.report.view' },
  { id: 'wht', title: 'Withholding tax statement', group: 'Finance', permission: 'fin.report.view' },
] as const satisfies ReadonlyArray<{ id: string; title: string; group: string; permission: PermissionKey }>;
export type DepartmentReport = (typeof departmentReports)[number]['id'];
export const DepartmentReportQuery = z.object({ from: z.string().date().optional(), to: z.string().date().optional() }).strict();
export type DepartmentReportQuery = z.infer<typeof DepartmentReportQuery>;
