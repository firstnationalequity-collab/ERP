import { z } from 'zod';

export const FinanceReport = z.enum([
  'trial-balance', 'profit-loss', 'balance-sheet', 'general-ledger',
  'inventory-valuation', 'stock-ledger', 'batch-cost',
  // Fixed assets (owner 2026-12-04, FIN-06; 0091).
  'fixed-asset-register', 'depreciation-schedule',
]);
export type FinanceReport = z.infer<typeof FinanceReport>;

const date = z.string().date();
const id = z.string().regex(/^[1-9]\d{0,17}$/);
export const FinanceReportQuery = z.object({
  from: date.optional(),
  to: date.optional(),
  compareFrom: date.optional(),
  compareTo: date.optional(),
  accountId: id.optional(),
  costCenterId: id.optional(),
  itemId: id.optional(),
  lotId: id.optional(),
  locationId: id.optional(),
  batchId: id.optional(),
}).strict();
export type FinanceReportQuery = z.infer<typeof FinanceReportQuery>;

export interface ReportColumn {
  key: string;
  title: string;
  format?: 'money' | 'quantity' | 'text' | 'date';
}
export interface ReportRow {
  key: string;
  cells: Record<string, string>;
  summary?: boolean;
  source?: { type: string; id: string | null; journalId?: string };
}
export interface FinanceReportResult {
  columns: ReportColumn[];
  rows: ReportRow[];
}
