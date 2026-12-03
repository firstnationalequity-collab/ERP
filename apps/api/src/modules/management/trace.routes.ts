import { Router } from 'express';
import { NumberLookup, TraceTarget } from '@albert/shared';
import { asyncHandler, authOf } from '../../core/auth/middleware';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { lotSummary, recallPdf, traceGraph, traceTargets } from './trace.service';

export const traceRouter = Router();
const view = requirePermission('qa.trace.view');
traceRouter.get('/search', view, asyncHandler(async (req, res) => {
  res.json(await traceTargets(authOf(req), NumberLookup.parse(req.query).q));
}));
traceRouter.get('/lots/:id', requireAnyPermission('inv.stock.view', 'qa.trace.view'), asyncHandler(async (req, res) => {
  const { id } = TraceTarget.parse({ kind: 'LOT', id: req.params.id });
  res.json(await lotSummary(authOf(req), id));
}));
traceRouter.get('/graph', view, asyncHandler(async (req, res) => {
  res.json(await traceGraph(authOf(req), TraceTarget.parse(req.query)));
}));
traceRouter.get('/recall.pdf', view, asyncHandler(async (req, res) => {
  const report = await recallPdf(authOf(req), TraceTarget.parse(req.query));
  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Digest': `sha-256=:${report.digest}:`,
    'X-Content-SHA256': report.sha256,
  }).attachment(report.filename).type('application/pdf').send(report.bytes);
}));
