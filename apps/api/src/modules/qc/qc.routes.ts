// /api/v1/qc/* — mounted behind authenticate + requireCurrentPassword (app.ts). M4.
// Reads need qc.view; each write declares its key. Status changes are action endpoints (POST /:id/submit |
// /approve | /reject), never PATCH; PATCH edits a DRAFT only (CLAUDE.md conventions).
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  ApproveLotRequest,
  ApproveSpecRequest,
  CorrectLotDatesRequest,
  DispositionListQuery,
  RejectLotRequest,
  CreateSpecRequest,
  CoaListQuery,
  CloseOosRequest,
  OosListQuery,
  ReissueCoaRequest,
  EnterResultsRequest,
  IssueCoaRequest,
  RetestResultRequest,
  RejectSpecRequest,
  ReviewResultsRequest,
  SampleListQuery,
  SetSpecTestsRequest,
  SpecListQuery,
  TakeSampleRequest,
  UpdateSpecRequest,
} from '@albert/shared';
import { requirePermission } from '../../core/rbac/require-permission';
import { asyncHandler, authOf, requestMeta } from '../../core/auth/middleware';
import { idempotent } from '../../core/idempotency/idempotency';
import * as specs from './specs.service';
import * as samples from './samples.service';
import * as dispositions from './dispositions.service';
import * as coas from './coas.service';
import * as oos from './oos.service';
import * as lotDates from './lot-dates.service';

const IdParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id') });
const idOf = (req: Request) => IdParam.parse(req.params).id;
const VIEW = requirePermission('qc.view');
const once = idempotent({ required: false });

export const qcRouter = Router();
const r = qcRouter;

// ---------------------------------------------------------------- specifications (M4 task 1; 0034)
// QC Analyst drafts and submits (qc.spec.manage); QC Manager approves with an e-signature or rejects (qc.spec.approve).
r.get('/specs', VIEW, asyncHandler(async (req, res) => { res.json(await specs.listSpecs(authOf(req), SpecListQuery.parse(req.query))); }));
r.get('/specs/:id', VIEW, asyncHandler(async (req, res) => { res.json(await specs.getSpec(authOf(req), idOf(req))); }));
r.post('/specs', requirePermission('qc.spec.manage'), asyncHandler(async (req, res) => {
  res.status(201).json(await specs.createSpec(authOf(req), CreateSpecRequest.parse(req.body)));
}));
r.patch('/specs/:id', requirePermission('qc.spec.manage'), asyncHandler(async (req, res) => {
  res.json(await specs.updateSpec(authOf(req), idOf(req), UpdateSpecRequest.parse(req.body)));
}));
r.put('/specs/:id/tests', requirePermission('qc.spec.manage'), asyncHandler(async (req, res) => {
  res.json(await specs.setSpecTests(authOf(req), idOf(req), SetSpecTestsRequest.parse(req.body)));
}));
r.post('/specs/:id/submit', requirePermission('qc.spec.manage'), once, asyncHandler(async (req, res) => {
  res.json(await specs.submitSpec(authOf(req), idOf(req)));
}));
r.post('/specs/:id/approve', requirePermission('qc.spec.approve'), once, asyncHandler(async (req, res) => {
  res.json(await specs.approveSpec(authOf(req), idOf(req), ApproveSpecRequest.parse(req.body), requestMeta(req)));
}));
r.post('/specs/:id/reject', requirePermission('qc.spec.approve'), once, asyncHandler(async (req, res) => {
  res.json(await specs.rejectSpec(authOf(req), idOf(req), RejectSpecRequest.parse(req.body).reason));
}));

// ---------------------------------------------------------------- sample queue, results, review (M4 task 2; 0035, 0036)
// QC Analyst takes the sample (posts SAMPLE_ISSUE: Idempotency-Key required) and enters results (qc.result.enter);
// QC Manager reviews them with an e-signature (qc.result.review).
r.get('/samples', VIEW, asyncHandler(async (req, res) => { res.json(await samples.listSamples(authOf(req), SampleListQuery.parse(req.query))); }));
r.get('/samples/:id', VIEW, asyncHandler(async (req, res) => { res.json(await samples.getSample(authOf(req), idOf(req))); }));
r.post('/samples/:id/take', requirePermission('qc.result.enter'), idempotent(), asyncHandler(async (req, res) => {
  res.json(await samples.takeSample(authOf(req), idOf(req), TakeSampleRequest.parse(req.body)));
}));
r.post('/samples/:id/results', requirePermission('qc.result.enter'), once, asyncHandler(async (req, res) => {
  res.json(await samples.enterResults(authOf(req), idOf(req), EnterResultsRequest.parse(req.body)));
}));
// Re-test (task 4; 0039): a new row repeating the test's latest result, with a reason.
const ResultParam = z.object({ id: z.string().regex(/^\d+$/, 'Invalid id'), resultId: z.string().regex(/^\d+$/, 'Invalid id') });
r.post('/samples/:id/results/:resultId/retest', requirePermission('qc.result.enter'), once, asyncHandler(async (req, res) => {
  const p = ResultParam.parse(req.params);
  res.json(await samples.retestResult(authOf(req), p.id, p.resultId, RetestResultRequest.parse(req.body)));
}));
r.post('/samples/:id/review', requirePermission('qc.result.review'), once, asyncHandler(async (req, res) => {
  res.json(await samples.reviewResults(authOf(req), idOf(req), ReviewResultsRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- lot disposition (M4 task 3; 0037)
// QC Manager approves or rejects a material lot with an e-signature on the lot (qc.lot.change_status). FG lots: QA.
r.get('/lots', VIEW, asyncHandler(async (req, res) => { res.json(await dispositions.listDispositionLots(authOf(req), DispositionListQuery.parse(req.query))); }));
r.get('/lots/:id', VIEW, asyncHandler(async (req, res) => { res.json(await dispositions.getDispositionLot(authOf(req), idOf(req))); }));
r.post('/lots/:id/approve', requirePermission('qc.lot.change_status'), once, asyncHandler(async (req, res) => {
  res.json(await dispositions.approveLot(authOf(req), idOf(req), ApproveLotRequest.parse(req.body), requestMeta(req)));
}));
r.post('/lots/:id/reject', requirePermission('qc.lot.change_status'), once, asyncHandler(async (req, res) => {
  res.json(await dispositions.rejectLot(authOf(req), idOf(req), RejectLotRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- lot date correction (M5 task 1; 0043)
// QC Manager (qc.lot.correct_dates) corrects a wrong mfg / expiry / retest date of a material lot while it is
// QUARANTINE / UNDER_TEST, with an e-signature APPROVED, a reason and the supplier's CoA on the sample request.
r.get('/lots/:id/date-corrections', VIEW, asyncHandler(async (req, res) => { res.json(await lotDates.getLotDates(authOf(req), idOf(req))); }));
r.post('/lots/:id/date-corrections', requirePermission('qc.lot.correct_dates'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await lotDates.correctLotDates(authOf(req), idOf(req), CorrectLotDatesRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- certificates of analysis (M4 task 4; 0039)
// QC Manager (qc.coa.issue) issues one certificate per QC approval of a material lot, with an e-signature; the stored
// PDF is re-checked against its SHA-256 on every download.
r.get('/coas', VIEW, asyncHandler(async (req, res) => { res.json(await coas.listCoas(authOf(req), CoaListQuery.parse(req.query))); }));
r.get('/coas/candidates', VIEW, asyncHandler(async (req, res) => { res.json(await coas.listCoaCandidates(authOf(req))); }));
r.get('/coas/:id', VIEW, asyncHandler(async (req, res) => { res.json(await coas.getCoa(authOf(req), idOf(req))); }));
r.get('/coas/:id/pdf', VIEW, asyncHandler(async (req, res) => {
  const { fileName, pdf } = await coas.coaPdf(authOf(req), idOf(req));
  res.type('application/pdf').set('Content-Disposition', `inline; filename="${fileName}"`).send(pdf);
}));
r.post('/coas', requirePermission('qc.coa.issue'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await coas.issueCoa(authOf(req), IssueCoaRequest.parse(req.body), requestMeta(req)));
}));
// Correction (0040): a new version of the same certificate; the old version stays downloadable (SUPERSEDED).
r.post('/coas/:id/reissue', requirePermission('qc.coa.issue'), once, asyncHandler(async (req, res) => {
  res.status(201).json(await coas.reissueCoa(authOf(req), idOf(req), ReissueCoaRequest.parse(req.body), requestMeta(req)));
}));

// ---------------------------------------------------------------- OOS investigations (M4 task 4b; 0040)
// Opened automatically by the review of a failed result; the QC Manager (qc.oos.close), never the analyst of the
// failed result, closes it with an e-signature: INVALIDATED (assignable cause; re-test allowed) or CONFIRMED.
r.get('/oos', VIEW, asyncHandler(async (req, res) => { res.json(await oos.listOos(authOf(req), OosListQuery.parse(req.query))); }));
r.get('/oos/:id', VIEW, asyncHandler(async (req, res) => { res.json(await oos.getOos(authOf(req), idOf(req))); }));
r.post('/oos/:id/close', requirePermission('qc.oos.close'), once, asyncHandler(async (req, res) => {
  res.json(await oos.closeOos(authOf(req), idOf(req), CloseOosRequest.parse(req.body), requestMeta(req)));
}));
