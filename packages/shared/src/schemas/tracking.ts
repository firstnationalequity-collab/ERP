import { z } from 'zod';

export const TrackingView = ['procurement', 'sales', 'uninvoiced'] as const;
export const TrackingQuery = z.object({
  view: z.enum(TrackingView), from: z.string().date().optional(), to: z.string().date().optional(),
  search: z.string().trim().max(120).optional(), status: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
}).strict();
export type TrackingQuery = z.infer<typeof TrackingQuery>;

export interface TrackingStage { id: string; number: string; status: string; date: string }
export interface TrackingRow {
  id: string; date: string; party: string | null; item: string | null;
  stages: Record<string, TrackingStage | null>;
  unbilledQty: string | null;
}
