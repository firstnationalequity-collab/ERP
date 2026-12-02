import type { Queryable } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import * as repo from './batch-costs.repo';

function assertMayRead(auth: AuthContext) {
  if (!auth.permissions.has('fin.costing.view')) throw new AppError('FORBIDDEN', 'Batch costing permission required');
}

export function batchCosts(q: Queryable, auth: AuthContext, from: string, to: string, batchId?: string) {
  assertMayRead(auth);
  return repo.batchCosts(q, auth.companyId, from, to, batchId);
}

export function findReportBatches(q: Queryable, auth: AuthContext, input: Parameters<typeof repo.findReportBatches>[2]) {
  assertMayRead(auth);
  return repo.findReportBatches(q, auth.companyId, input);
}
