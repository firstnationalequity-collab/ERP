import { z } from 'zod';
import type { PermissionKey } from '../permissions';

export const NumberLookup = z.object({ q: z.string().trim().min(2).max(100) }).strict();
export const LookupKind = ['PO','GRN','LOT','BATCH','SO','DO','SI','CN','JV','DEV','OOS','COA'] as const;
export type LookupKind = (typeof LookupKind)[number];
export interface NumberMatch { kind: LookupKind; id: string; number: string; label?: string }
export const DocumentLinks: Record<LookupKind, { path: string; permission: PermissionKey }> = {
  PO: { path: '/purch/orders', permission: 'purch.view' },
  GRN: { path: '/purch/grns', permission: 'purch.view' },
  LOT: { path: '/quality/lots', permission: 'inv.stock.view' },
  BATCH: { path: '/prod/orders', permission: 'prod.view' },
  SO: { path: '/sales/orders', permission: 'sales.view' },
  DO: { path: '/sales/delivery-orders', permission: 'fg.view' },
  SI: { path: '/fin/sales-invoices', permission: 'fin.view' },
  CN: { path: '/fin/credit-notes', permission: 'fin.view' },
  JV: { path: '/fin/journals', permission: 'fin.view' },
  DEV: { path: '/qa/deviations', permission: 'qa.view' },
  OOS: { path: '/qc/oos', permission: 'qc.view' },
  COA: { path: '/qc/coas', permission: 'qc.view' },
};

export const DashboardLotsQuery = z.object({
  kind: z.enum(['expiry','retest']), page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
}).strict();
export type DashboardLotsQuery = z.infer<typeof DashboardLotsQuery>;
export const DashboardQuery = z.object({ from: z.string().date().optional(), to: z.string().date().optional() }).strict();
export type DashboardQuery = z.infer<typeof DashboardQuery>;
export interface DashboardAmount { id: string; name: string; amount: string }
export interface MinimumStockItem { id: string; code: string; name: string; unit: string; minimum: string; qty: string }
export interface DashboardLot { id: string; number: string; date: string | null; name?: string; qty?: string; unit?: string; value?: string }
export interface ManagementDashboard {
  asOf: string;
  period: { from: string; to: string };
  topVendors?: DashboardAmount[];
  minimumStock?: MinimumStockItem[];
  salesSegments?: Record<'category' | 'product' | 'customer', DashboardAmount[]>;
  balanceSheet?: { assets: string; liabilities: string; equity: string };
  topExpenses?: (DashboardAmount & { code: string })[];
  sales?: { today: string; month: string; year: string; top: { id: string; name: string; amount: string }[] };
  cash?: { id: string; code: string; name: string; amount: string }[];
  receivables?: { total: string; overdue: string; buckets: string[] };
  payables?: { total: string; dueSoon: string; overdue: string };
  creditHold?: { id: string; name: string; count: number }[];
  inventory?: { categories?: Record<string, string>; total?: string; gl?: string; expiringValue?: string;
    expiringCount: number; expiringDays?: number; retestCount: number };
  slowStock?: { days: number; count: number };
  batches?: { planned: number; inProcess: number; awaitingQa: number; released: number };
  qc?: { samples: number; oos: number };
  deviations?: number;
  approvals?: { type: string; underTwoDays: number; twoToSevenDays: number; overSevenDays: number }[];
  reopened?: { id: string; name: string; at: string; by: string; reason: string | null }[];
  fbrFailed?: number;
  taxUnconfirmed?: number;
  placeholdersInUse?: number;
  overdueGatePasses?: number;
}

export interface SlowStockItem { id: string; code: string; name: string; unit: string; qty: string; lastMoved: string }

export const TraceTarget = z.object({ kind: z.enum(['LOT', 'BATCH']), id: z.string().regex(/^[1-9]\d{0,17}$/) }).strict();
export type TraceTarget = z.infer<typeof TraceTarget>;
export interface LotSummary {
  id: string; number: string; item: string; itemCode: string; itemType: string; status: string; unit: string;
  expiry: string | null; retest: string | null; manufacturer: string | null; assay: string | null;
}
export interface TraceQc {
  coas: { id: string; number: string; version: number }[];
  results: { sampleId: string; test: string; value: string; passed: boolean; reviewed: boolean; invalidated: boolean }[];
  oos: { id: string; number: string; status: string }[];
}
export interface TraceMaterial extends LotSummary {
  issued: string; returned: string; planPotency: string | null;
  receipt: { id: string; number: string; vendor: string; manufacturer: string | null; manufacturerBatch: string | null } | null;
  qc: TraceQc;
}
export interface TraceBatch {
  id: string; number: string; product: string; status: string; formulaId: string; formulaVersion: number;
  records: { id: string; version: number; status: string }[];
  deviations: { id: string; number: string; status: string; category: string }[];
  materials: TraceMaterial[];
  outputs: (LotSummary & { qc: TraceQc })[];
}
export interface TraceDelivery {
  lotId: string; deliveryId: string; number: string; customerId: string; customer: string; quantity: string;
  contact: string | null; address: string | null;
  invoices: { id: string; number: string; quantity: string; unit: string; status: string }[];
}
export interface TraceGraph {
  target: NumberMatch;
  asOf: string;
  lot: LotSummary | null;
  lotQc: TraceQc | null;
  batches: TraceBatch[];
  affectedLots: LotSummary[];
  deliveries: TraceDelivery[];
}
