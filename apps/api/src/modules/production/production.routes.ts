// /api/v1/prod/* — mounted behind authenticate + requireCurrentPassword (app.ts). M6.
// Reads need prod.view; each write declares its key. Status changes are action endpoints, never PATCH;
// PATCH changes a PLANNED batch only.
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  CheckLineClearanceRequest,
  CheckOutputRequest,
  CreateProductionOrderRequest,
  GenerateBmrRequest,
  ExtraIssueReportQuery,
  ExtraIssueRequest,
  IssueMaterialRequest,
  ProductionOrderCancelRequest,
  ProductionOrderListQuery,
  RecordLineClearanceRequest,
  RecordOutputRequest,
  ReconcilePackagingRequest,
  ReturnMaterialRequest,
  SignStageRequest,
  SubmitBatchCloseRequest,
  UpdateProductionOrderRequest,
  VerifyIssueRequest,
  ForecastQuery,
  GeneratePlanRequest,
  PlanRequisitionRequest,
  SetForecastRequest,
} from '@albert/shared';
import { requireAnyPermission, requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf, requestMeta } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as orders from './orders.service';
import * as issues from './issues.service';
import * as extraIssues from './extra-issues.service';
import * as stages from './stages.service';
import * as outputs from './outputs.service';
import * as packaging from './packaging.service';
import * as closes from './closes.service';
import * as bmrs from './bmrs.service';
import * as planning from './planning.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('prod.view');
const PLAN = requirePermission('prod.order.manage');
const once = idempotent({ required: false });

export const productionRouter = Router();
const r = productionRouter;

// ---------------------------------------------------------------- planning / MRP (PLN-01, 03, 04; 0107)
// Read-only plans; the Planner (prod.plan.manage) keeps forecasts, generates plans and creates drafts from them.
const PLANNING = requirePermission('prod.plan.manage');
r.get('/forecasts', VIEW, asyncHandler(async (req, res) => { res.json(await planning.listForecasts(authOf(req), ForecastQuery.parse(req.query))); }));
r.put('/forecasts', PLANNING, asyncHandler(async (req, res) => { res.json(await planning.setForecast(authOf(req), SetForecastRequest.parse(req.body))); }));
r.get('/plans', VIEW, asyncHandler(async (req, res) => { res.json(await planning.listPlans(authOf(req))); }));
r.get('/plans/:id', VIEW, asyncHandler(async (req, res) => { res.json(await planning.getPlan(authOf(req), idOf(req))); }));
r.post('/plans', PLANNING, asyncHandler(async (req, res) => { res.status(201).json(await planning.generatePlan(authOf(req), GeneratePlanRequest.parse(req.body))); }));
r.post('/plans/:id/requisition', PLANNING, once, asyncHandler(async (req, res) => {
  res.json(await planning.createPlanRequisition(authOf(req), idOf(req), PlanRequisitionRequest.parse(req.body)));
}));
r.post('/plans/:id/production-orders', PLANNING, once, asyncHandler(async (req, res) => { res.json(await planning.createPlanOrders(authOf(req), idOf(req))); }));

// ---------------------------------------------------------------- production orders (Planner, prod.order.manage)
r.get('/orders', VIEW, asyncHandler(async (req, res) => { res.json(await orders.listProductionOrders(authOf(req), ProductionOrderListQuery.parse(req.query))); }));
r.get('/orders/:id', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getProductionOrder(authOf(req), idOf(req))); }));
r.get('/orders/:id/release-check', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getReleaseCheck(authOf(req), idOf(req))); }));
r.get('/orders/:id/requirement', VIEW, asyncHandler(async (req, res) => { res.json(await orders.getRequirement(authOf(req), idOf(req))); }));
r.post('/orders', PLAN, asyncHandler(async (req, res) => {
  res.status(201).json(await orders.createProductionOrder(authOf(req), CreateProductionOrderRequest.parse(req.body)));
}));
r.patch('/orders/:id', PLAN, asyncHandler(async (req, res) => {
  res.json(await orders.updateProductionOrder(authOf(req), idOf(req), UpdateProductionOrderRequest.parse(req.body)));
}));
// Release reserves the lot plan (FEFO, potency-adjusted); refused with the release check's first problem.
r.post('/orders/:id/release', PLAN, once, asyncHandler(async (req, res) => { res.json(await orders.releaseProductionOrder(authOf(req), idOf(req))); }));
// Cancel: the map holds each move's key (PLANNED: prod.order.manage; RELEASED: prod.order.cancel_released, owner 2026-12-01).
r.post('/orders/:id/cancel', VIEW, once, asyncHandler(async (req, res) => {
  res.json(await orders.cancelProductionOrder(authOf(req), idOf(req), ProductionOrderCancelRequest.parse(req.body).reason));
}));

// ---------------------------------------------------------------- material issue by scan + dispensing checker; returns (task 3)
// Issue / return: the Storekeeper (inv.movement.post). Verify: a different user holding prod.stage.sign (checker).
r.get('/extra-issues', requireAnyPermission('prod.view', 'fin.costing.view'), asyncHandler(async (req, res) => {
  res.json(await extraIssues.extraIssueReport(authOf(req), ExtraIssueReportQuery.parse(req.query)));
}));
r.get('/orders/:id/issues', VIEW, asyncHandler(async (req, res) => { res.json(await issues.listIssues(authOf(req), idOf(req))); }));
r.post('/orders/:id/issues', requirePermission('inv.movement.post'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await issues.issueMaterial(authOf(req), idOf(req), IssueMaterialRequest.parse(req.body), requestMeta(req)));
}));
// Extra issue (0075): the Storekeeper with the Production Manager's authorisation at the same terminal.
r.get('/orders/:id/open-deviations', VIEW, asyncHandler(async (req, res) => {
  res.json(await issues.openDeviationsForExtraIssue(authOf(req), idOf(req)));
}));
r.post('/orders/:id/extra-issues', requirePermission('inv.movement.post'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await issues.extraIssue(authOf(req), idOf(req), ExtraIssueRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/issues/:issueId/verify', requirePermission('prod.stage.sign'), once, asyncHandler(async (req, res) => {
  const issueId = z.string().regex(/^\d+$/, 'Invalid id').parse(req.params.issueId);
  res.json(await issues.verifyIssue(authOf(req), idOf(req), issueId, VerifyIssueRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/returns', requirePermission('inv.movement.post'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await issues.returnMaterial(authOf(req), idOf(req), ReturnMaterialRequest.parse(req.body)));
}));

// ---------------------------------------------------------------- stages, line clearance, resource hours (task 4; 0056)
// Clear the line and sign a stage: prod.stage.sign. Verify / reject a clearance: IPQA (qa.line_clearance.verify).
const subId = (req: Request, name: string) => z.string().regex(/^\d+$/, 'Invalid id').parse(req.params[name]);
r.get('/production-lines', VIEW, asyncHandler(async (req, res) => { res.json(await stages.floorProductionLines(authOf(req))); }));
r.get('/orders/:id/stages', VIEW, asyncHandler(async (req, res) => { res.json(await stages.listStages(authOf(req), idOf(req))); }));
r.post('/orders/:id/stages/:stageId/clearances', requirePermission('prod.stage.sign'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await stages.recordClearance(authOf(req), idOf(req), subId(req, 'stageId'), RecordLineClearanceRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/clearances/:clearanceId/verify', requirePermission('qa.line_clearance.verify'), once, asyncHandler(async (req, res) => {
  res.json(await stages.checkClearance(authOf(req), idOf(req), subId(req, 'clearanceId'), 'VERIFIED', CheckLineClearanceRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/clearances/:clearanceId/reject', requirePermission('qa.line_clearance.verify'), once, asyncHandler(async (req, res) => {
  res.json(await stages.checkClearance(authOf(req), idOf(req), subId(req, 'clearanceId'), 'REJECTED', CheckLineClearanceRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/stages/:stageId/sign', requirePermission('prod.stage.sign'), once, asyncHandler(async (req, res) => {
  res.json(await stages.signStage(authOf(req), idOf(req), subId(req, 'stageId'), SignStageRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- output / yield, doer + checker (task 5; 0057)
// Record: the doer (prod.stage.sign). Verify / reject: a different user holding prod.output.verify (creates the FG lot).
r.get('/orders/:id/outputs', VIEW, asyncHandler(async (req, res) => { res.json(await outputs.listOutputs(authOf(req), idOf(req))); }));
r.post('/orders/:id/outputs', requirePermission('prod.stage.sign'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await outputs.recordOutput(authOf(req), idOf(req), RecordOutputRequest.parse(req.body), requestMeta(req)));
}));
// Printed packaging reconciliation (owner 2026-12-04, PRD-06; 0098).
r.get('/orders/:id/packaging', VIEW, asyncHandler(async (req, res) => { res.json(await packaging.batchPackaging(authOf(req), idOf(req))); }));
r.post('/orders/:id/packaging', requirePermission('prod.stage.sign'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await packaging.reconcilePackaging(authOf(req), idOf(req), ReconcilePackagingRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/outputs/:outputId/verify', requirePermission('prod.output.verify'), once, asyncHandler(async (req, res) => {
  res.json(await outputs.checkOutput(authOf(req), idOf(req), subId(req, 'outputId'), 'VERIFIED', CheckOutputRequest.parse(req.body), requestMeta(req)));
}));
r.post('/orders/:id/outputs/:outputId/reject', requirePermission('prod.output.verify'), once, asyncHandler(async (req, res) => {
  res.json(await outputs.checkOutput(authOf(req), idOf(req), subId(req, 'outputId'), 'REJECTED', CheckOutputRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- batch close (task 6; 0059)
// Submit: the Production Supervisor (prod.batch.close) opens the BATCH_CLOSE approval; the Production Manager approves it in
// the approvals inbox (e-signature, prod.batch.approve_close), which costs the batch and moves it to AWAITING_QA.
r.get('/orders/:id/close', VIEW, asyncHandler(async (req, res) => { res.json(await closes.getBatchClose(authOf(req), idOf(req))); }));
r.post('/orders/:id/close', requirePermission('prod.batch.close'), once, asyncHandler(async (req, res) => {
  SubmitBatchCloseRequest.parse(req.body ?? {});
  res.json(await closes.submitBatchClose(authOf(req), idOf(req)));
}));

r.get('/orders/:id/bmr', VIEW, asyncHandler(async (req, res) => {
  res.json(await bmrs.listBatchRecords(authOf(req), idOf(req)));
}));
r.post('/orders/:id/bmr', requirePermission('prod.batch.close'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await bmrs.generateBatchRecord(authOf(req), idOf(req), GenerateBmrRequest.parse(req.body ?? {})));
}));
r.get('/orders/:id/bmr/:docId/pdf', VIEW, asyncHandler(async (req, res) => {
  const { fileName, bytes } = await bmrs.batchRecordPdf(authOf(req), idOf(req), subId(req, 'docId'));
  res.attachment(fileName).set('Cache-Control', 'no-store').send(bytes);
}));
