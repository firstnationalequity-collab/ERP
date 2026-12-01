// Batch close (build-plan M6 task 6; architecture §4 IN_PROCESS → AWAITING_QA, §6 conversion / FG cost adjustment /
// actual batch cost; owner Q8, Q11, Q13; owner 2026-12-01 toll batch close; 0059).
//   Submit (Production Supervisor, prod.batch.close): IN_PROCESS batch with a VERIFIED output in its yield range
//   (YIELD_OUT_OF_RANGE unless a matching deviation is closed), every issue verified (DISPENSING_NOT_VERIFIED) and a cost rate in
//   force today for every line it ran on (COST_RATE_MISSING); opens the BATCH_CLOSE approval (one open at a time).
//   Approve (Production Manager in the approvals inbox, e-signature APPROVED, prod.batch.approve_close; never the
//   requester): one transaction
//     - costs the batch: materials = own lots issued net of returns; per signed stage machine h × machine rate,
//       labour h × labour rate, overhead % × (machine + labour), each rounded half-up to 2 decimals, at the rates in
//       force on the close date (fin.cost_rates via finance's costRatesOn);
//     - CONVERSION_ABSORB: Dr WIP / Cr labour absorbed, machine overhead absorbed (machine + overhead);
//     - own batch: closeBatchCost adds batch cost − value at output to the FG lot (value-only BATCH_CLOSE row +
//       FG_COST_ADJUSTMENT); when the lot holds nothing (LOT_EMPTY) that difference goes to PRODUCTION_VARIANCE
//       instead (owner Q11) and the lot is marked closed;
//     - toll batch: ALBERT material left in WIP + conversion → TOLL_BATCH_COST (Dr cost of toll manufacturing / Cr WIP);
//       the customer's FG lot stays at zero value and is marked closed (owner 2026-12-01);
//     - releases what is still reserved for the batch, writes prod.batch_closes (+ one resource row per stage) and moves
//       the batch IN_PROCESS → AWAITING_QA. The batch's WIP is then zero (service and DB).
//   Reject: the batch stays IN_PROCESS; the Supervisor submits again.
// The DB re-checks each rule (0059).
import { Decimal } from 'decimal.js';
import type { BatchCloseCostDto, BatchCloseDto, BatchCloseResourceDto } from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { latestApprovalOf, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import type { ApprovalRow } from '../../core/approvals/approvals.repo';
import { transition } from '../../core/transition/transition';
import { userNames } from '../../core/access/access.service';
import {
  closeBatchCost,
  lockLotHolding,
  money,
  movementsOfDocument,
  onHandOfLots,
  releaseReservation,
  reservationsOfDocument,
} from '../../engines/inventory';
import { postJournal, postStockJournal, productionOrderBalance, type JournalLineInput } from '../../engines/posting';
import { costRatesOn, type CostRateInForce } from '../finance/cost-rates.service';
import { productionLineRefs } from '../masters/production-refs.service';
import { hasClosedYieldDeviation } from '../qa/deviations.service';
import { PROD_ORDER_DOC, PRODUCTION_ORDER_TABLE, ProductionOrderMoves } from './orders.service';
import * as repo from './production.repo';

export const BATCH_CLOSE_DOC_TYPE = 'BATCH_CLOSE';

const m2 = (v: Decimal.Value) => new Decimal(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const ddmmyyyy = (d: string) => d.split('-').reverse().join('-');

/** One stage's conversion cost (each part rounded half-up to 2 decimals; overhead on the rounded machine + labour). */
export function stageCost(machineHours: string, labourHours: string, rate: Pick<CostRateInForce, 'machineRate' | 'labourRate' | 'overheadPct'>) {
  const machine = m2(new Decimal(machineHours).times(rate.machineRate));
  const labour = m2(new Decimal(labourHours).times(rate.labourRate));
  const overhead = m2(machine.plus(labour).times(rate.overheadPct).div(100));
  return { machine, labour, overhead };
}

interface Problem {
  code: 'INVALID_TRANSITION' | 'OUTPUT_NOT_VERIFIED' | 'DISPENSING_NOT_VERIFIED' | 'YIELD_OUT_OF_RANGE' | 'COST_RATE_MISSING';
  message: string;
}

interface Costing {
  cost: BatchCloseCostDto;
  /** Rate row per stage id (complete when no COST_RATE_MISSING problem). */
  rates: Map<string, CostRateInForce>;
  output: repo.ProductionOutputRow | null;
  problems: Problem[];
}

// ---------------------------------------------------------------- reads

export async function getBatchClose(auth: AuthContext, orderId: string): Promise<BatchCloseDto> {
  const order = await repo.findOrder(db, auth.companyId, orderId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  const approval = await latestApprovalOf(db, auth.companyId, PRODUCTION_ORDER_TABLE, order.id);
  const closeRow = await repo.findClose(db, order.id);
  const base = { orderId: order.id, batchNo: order.batchNo, status: order.status, approvalId: approval?.id ?? null, approvalStatus: approval?.status ?? null };
  if (closeRow) {
    const stages = await repo.stagesOf(db, order.id);
    const resources = await repo.closeResourcesOf(db, closeRow.id);
    const lines = await productionLineRefs(db, auth.companyId, resources.map((r) => r.productionLineId));
    const names = await userNames(db, [closeRow.createdBy]);
    return {
      ...base,
      blockers: [],
      preview: null,
      closed: {
        isToll: closeRow.isToll,
        materialsCost: closeRow.materialsCost,
        machineCost: closeRow.machineCost,
        labourCost: closeRow.labourCost,
        overheadCost: closeRow.overheadCost,
        conversionCost: closeRow.conversionCost,
        batchCost: closeRow.batchCost,
        outputValue: closeRow.outputValue,
        fgAdjustment: closeRow.fgAdjustment,
        varianceValue: closeRow.varianceValue,
        tollCost: closeRow.tollCost,
        resources: resources.map((r): BatchCloseResourceDto => {
          const s = stages.find((x) => x.id === r.batchStageId);
          return {
            batchStageId: r.batchStageId,
            stageNo: s?.stageNo ?? 0,
            stageName: s?.name ?? '',
            productionLineId: r.productionLineId,
            lineCode: lines.get(r.productionLineId)?.code ?? '',
            machineHours: r.machineHours,
            labourHours: r.labourHours,
            costRateId: r.costRateId,
            machineRate: r.machineRate,
            labourRate: r.labourRate,
            overheadPct: r.overheadPct,
            machineCost: r.machineCost,
            labourCost: r.labourCost,
            overheadCost: r.overheadCost,
          };
        }),
        closeDate: closeRow.closeDate,
        closedBy: closeRow.createdBy,
        closedByName: names.get(closeRow.createdBy) ?? null,
        closedAt: closeRow.createdAt.toISOString(),
        lotId: closeRow.lotId,
      },
    };
  }
  const c = await costBatch(db, auth.companyId, order, companyToday(), null);
  const pending = approval?.status === 'PENDING' ? ['The close waits for the Production Manager\'s approval'] : [];
  return { ...base, blockers: [...c.problems.map((p) => p.message), ...pending], preview: c.output?.status === 'VERIFIED' ? c.cost : null, closed: null };
}

// ---------------------------------------------------------------- submit (Production Supervisor)

export async function submitBatchClose(auth: AuthContext, orderId: string): Promise<BatchCloseDto> {
  await withTransaction(txContext(auth), async (tx) => {
    const order = await repo.lockOrder(tx, auth.companyId, orderId);
    if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
    const open = await latestApprovalOf(tx, auth.companyId, PRODUCTION_ORDER_TABLE, order.id);
    if (open?.status === 'PENDING') {
      throw new AppError('ALREADY_EXISTS', `The close of batch ${order.batchNo} already waits for approval`, { approvalId: open.id });
    }
    refuseOnProblems((await costBatch(tx, auth.companyId, order, companyToday(), null)).problems);
    await startApproval(tx, auth, {
      docType: BATCH_CLOSE_DOC_TYPE,
      docTable: PRODUCTION_ORDER_TABLE,
      docId: order.id,
      docNo: order.batchNo,
      value: { measure: 'NONE' },
    });
  });
  return getBatchClose(auth, orderId);
}

// ---------------------------------------------------------------- approval (Production Manager)

registerApprovalHandler(BATCH_CLOSE_DOC_TYPE, {
  // Before any signature is recorded: the batch can still be closed by this approver.
  async assertMayApprove(tx, approval, actor) {
    const order = await lockOrderToClose(tx, actor, approval);
    refuseOnProblems((await costBatch(tx, actor.companyId, order, companyToday(), null)).problems);
  },
  async onApproved(tx, approval, actor) {
    await closeBatch(tx, actor, approval);
  },
  // A rejected close leaves the batch IN_PROCESS; the Supervisor submits again.
  async onRejected() {},
});

async function lockOrderToClose(tx: Tx, actor: AuthContext, approval: ApprovalRow): Promise<repo.ProductionOrderRow> {
  const order = await repo.lockOrder(tx, actor.companyId, approval.docId);
  if (!order) throw new AppError('NOT_FOUND', 'Production order not found');
  return order;
}

function refuseOnProblems(problems: Problem[]): void {
  const first = problems[0];
  if (first) throw new AppError(first.code, first.message, { problems });
}

async function closeBatch(tx: Tx, actor: AuthContext, approval: ApprovalRow): Promise<void> {
  const order = await lockOrderToClose(tx, actor, approval);
  const date = companyToday();
  const lotId = (await repo.outputsOf(tx, order.id)).find((o) => o.status === 'VERIFIED')?.lotId ?? null;
  // Lock the FG lot before costing, so its holding cannot move under the close.
  const holding = lotId ? await lockLotHolding(tx, actor, lotId) : null;
  const c = await costBatch(tx, actor.companyId, order, date, holding?.qty ?? null);
  refuseOnProblems(c.problems);
  if (!holding || !c.output) throw new AppError('OUTPUT_NOT_VERIFIED', `Batch ${order.batchNo} has no verified output`);
  const cost = c.cost;
  const doc = { refDocType: PROD_ORDER_DOC, refDocId: order.id };
  const onBatch = { productionOrderId: order.id };
  const label = `batch ${order.batchNo}`;

  // Conversion absorbed into WIP (owner Q13): Dr WIP / Cr labour absorbed, machine overhead absorbed.
  let conversionEntryId: string | null = null;
  if (new Decimal(cost.conversionCost).gt(0)) {
    const machineAndOverhead = new Decimal(cost.machineCost).plus(cost.overheadCost);
    const lines: JournalLineInput[] = [
      { role: 'WIP', debit: cost.conversionCost, ...onBatch, narration: `Conversion of ${label}` },
      ...(new Decimal(cost.labourCost).gt(0) ? [{ role: 'LABOUR_ABSORBED' as const, credit: cost.labourCost, ...onBatch }] : []),
      ...(machineAndOverhead.gt(0) ? [{ role: 'OVERHEAD_ABSORBED' as const, credit: money(machineAndOverhead), ...onBatch }] : []),
    ];
    const entry = await postJournal(tx, actor, {
      event: 'CONVERSION_ABSORB',
      sourceType: PROD_ORDER_DOC,
      sourceId: order.id,
      date,
      narration: `Conversion absorbed at close of ${label}: machine ${cost.machineCost}, labour ${cost.labourCost}, overhead ${cost.overheadCost}`,
      lines,
    });
    conversionEntryId = entry.id;
  }

  let adjustmentMovementId: string | null = null;
  let closingEntryId: string | null = null;
  if (cost.isToll) {
    // Owner 2026-12-01: ALBERT material + conversion → cost of toll manufacturing; the customer's lot stays at zero.
    if (new Decimal(cost.tollCost).gt(0)) {
      const entry = await postJournal(tx, actor, {
        event: 'TOLL_BATCH_COST',
        sourceType: PROD_ORDER_DOC,
        sourceId: order.id,
        date,
        narration: `Toll ${label} closed: ALBERT material ${cost.materialsCost} + conversion ${cost.conversionCost} to cost of toll manufacturing`,
        lines: [
          { role: 'TOLL_MANUFACTURING_COST', debit: cost.tollCost, ...onBatch },
          { role: 'WIP', credit: cost.tollCost, ...onBatch },
        ],
      });
      closingEntryId = entry.id;
    }
    await closeBatchCost(tx, actor, { lotId: holding.lotId, batchCost: '0.00', date, ...doc });
  } else if (new Decimal(holding.qty).gt(0)) {
    // Owner Q8: conversion + true-up onto the FG stock still held.
    const closed = await closeBatchCost(tx, actor, { lotId: holding.lotId, batchCost: cost.batchCost, date, ...doc });
    if (closed.adjustment) {
      await postStockJournal(tx, actor, {
        movements: [closed.adjustment],
        narration: `Cost of ${label} at close: ${cost.batchCost} (at output ${cost.outputValue})`,
        dimensions: onBatch,
      });
      adjustmentMovementId = closed.adjustment.id;
    }
  } else {
    // Owner Q11: the whole FG lot left before close (LOT_EMPTY) → production variance.
    const variance = new Decimal(cost.varianceValue);
    if (!variance.isZero()) {
      const amount = money(variance.abs());
      const entry = await postJournal(tx, actor, {
        event: 'PRODUCTION_VARIANCE',
        sourceType: PROD_ORDER_DOC,
        sourceId: order.id,
        date,
        narration: `FG lot of ${label} empty at close: ${cost.varianceValue} to production variance`,
        lines: variance.gt(0)
          ? [{ role: 'PRODUCTION_VARIANCE', debit: amount, ...onBatch }, { role: 'WIP', credit: amount, ...onBatch }]
          : [{ role: 'WIP', debit: amount, ...onBatch }, { role: 'PRODUCTION_VARIANCE', credit: amount, ...onBatch }],
      });
      closingEntryId = entry.id;
    }
    await closeBatchCost(tx, actor, { lotId: holding.lotId, batchCost: cost.outputValue, date, ...doc });
  }

  // Whatever is still reserved for the batch goes back to free stock.
  for (const r of await reservationsOfDocument(tx, actor.companyId, doc)) {
    if (new Decimal(r.qty).gt(0)) await releaseReservation(tx, actor, { ...doc, lotId: r.lotId });
  }

  const row = await repo.insertClose(tx, {
    orderId: order.id,
    approvalId: approval.id,
    lotId: holding.lotId,
    closeDate: date,
    isToll: cost.isToll,
    materialsCost: cost.materialsCost,
    machineCost: cost.machineCost,
    labourCost: cost.labourCost,
    overheadCost: cost.overheadCost,
    conversionCost: cost.conversionCost,
    batchCost: cost.batchCost,
    outputValue: cost.outputValue,
    fgAdjustment: cost.fgAdjustment,
    varianceValue: cost.varianceValue,
    tollCost: cost.tollCost,
    conversionEntryId,
    adjustmentMovementId,
    closingEntryId,
  });
  await repo.insertCloseResources(
    tx,
    cost.resources.map((r) => ({
      closeId: row.id,
      batchStageId: r.batchStageId,
      productionLineId: r.productionLineId,
      costRateId: r.costRateId!,
      machineHours: r.machineHours,
      labourHours: r.labourHours,
      machineRate: r.machineRate!,
      labourRate: r.labourRate!,
      overheadPct: r.overheadPct!,
      machineCost: r.machineCost!,
      labourCost: r.labourCost!,
      overheadCost: r.overheadCost!,
    })),
  );
  const wip = await productionOrderBalance(tx, actor.companyId, 'WIP', order.id);
  if (!new Decimal(wip).isZero()) {
    throw new AppError('VALIDATION_FAILED', `Batch ${order.batchNo} would still hold ${money(wip)} in WIP after the close`, { wip });
  }
  await transition(tx, ProductionOrderMoves, { entityId: order.id, to: 'AWAITING_QA', actor });
}

// ---------------------------------------------------------------- costing

/**
 * The batch's close as of `date`, with every reason it cannot be closed. `heldQty`: the FG lot's quantity under lock
 * (close); null reads it unlocked (preview / submit).
 */
async function costBatch(q: Queryable, companyId: string, order: repo.ProductionOrderRow, date: string, heldQty: string | null): Promise<Costing> {
  const problems: Problem[] = [];
  if (order.status !== 'IN_PROCESS') {
    problems.push({ code: 'INVALID_TRANSITION', message: `Batch ${order.batchNo} is ${order.status}; it is closed while IN_PROCESS` });
  }
  const output = (await repo.outputsOf(q, order.id)).find((o) => o.status === 'VERIFIED') ?? null;
  if (!output) problems.push({ code: 'OUTPUT_NOT_VERIFIED', message: `Batch ${order.batchNo} has no verified output` });
  const unverified = await repo.unverifiedIssueCount(q, order.id);
  if (unverified > 0) {
    problems.push({ code: 'DISPENSING_NOT_VERIFIED', message: `${unverified} material issue(s) of batch ${order.batchNo} wait for the dispensing checker` });
  }
  if (output && !output.yieldInRange && !(await hasClosedYieldDeviation(q, companyId, order.id))) {
    problems.push({
      code: 'YIELD_OUT_OF_RANGE',
      message: `Yield ${output.yieldPct} % is outside ${output.yieldMinPct}–${output.yieldMaxPct} %; a deviation is needed before close`,
    });
  }

  // Stages and the rates in force on the close date.
  const stages = (await repo.stagesOf(q, order.id)).filter((s) => s.status === 'SIGNED' && s.productionLineId);
  const lineIds = [...new Set(stages.map((s) => s.productionLineId!))];
  const rates = await costRatesOn(q, companyId, lineIds, date);
  const lines = await productionLineRefs(q, companyId, lineIds);
  const missing = lineIds.filter((l) => !rates.has(l)).map((l) => lines.get(l)?.code ?? l);
  if (missing.length > 0) {
    problems.push({ code: 'COST_RATE_MISSING', message: `No cost rate in force on ${ddmmyyyy(date)} for line(s) ${missing.join(', ')}` });
  }
  const stageRates = new Map<string, CostRateInForce>();
  let machine = new Decimal(0);
  let labour = new Decimal(0);
  let overhead = new Decimal(0);
  const resources = stages.map((s): BatchCloseResourceDto => {
    const rate = rates.get(s.productionLineId!);
    const machineHours = s.machineHours ?? '0';
    const labourHours = s.labourHours ?? '0';
    const base = {
      batchStageId: s.id,
      stageNo: s.stageNo,
      stageName: s.name,
      productionLineId: s.productionLineId!,
      lineCode: lines.get(s.productionLineId!)?.code ?? '',
      machineHours,
      labourHours,
    };
    if (!rate) return { ...base, costRateId: null, machineRate: null, labourRate: null, overheadPct: null, machineCost: null, labourCost: null, overheadCost: null };
    stageRates.set(s.id, rate);
    const sc = stageCost(machineHours, labourHours, rate);
    machine = machine.plus(sc.machine);
    labour = labour.plus(sc.labour);
    overhead = overhead.plus(sc.overhead);
    return {
      ...base,
      costRateId: rate.id,
      machineRate: rate.machineRate,
      labourRate: rate.labourRate,
      overheadPct: rate.overheadPct,
      machineCost: money(sc.machine),
      labourCost: money(sc.labour),
      overheadCost: money(sc.overhead),
    };
  });

  // Materials: own lots issued, net of returns (customer lots carry no value); value booked at output.
  const movements = await movementsOfDocument(q, companyId, { refDocType: PROD_ORDER_DOC, refDocId: order.id });
  const materials = movements
    .filter((m) => m.movementType === 'ISSUE' || m.movementType === 'ISSUE_RETURN')
    .reduce((sum, m) => sum.minus(m.value), new Decimal(0));
  const outputValue = new Decimal(movements.find((m) => m.id === output?.movementId)?.value ?? 0);
  const conversion = machine.plus(labour).plus(overhead);
  const batchCost = materials.plus(conversion);
  const isToll = order.customerId !== null;
  let held = heldQty;
  if (held === null && output?.lotId) held = (await onHandOfLots(q, companyId, [output.lotId])).get(output.lotId) ?? '0';
  const lotEmpty = held !== null && new Decimal(held).lte(0);
  const difference = batchCost.minus(outputValue);
  const cost: BatchCloseCostDto = {
    isToll,
    materialsCost: money(materials),
    machineCost: money(machine),
    labourCost: money(labour),
    overheadCost: money(overhead),
    conversionCost: money(conversion),
    batchCost: money(batchCost),
    outputValue: money(outputValue),
    fgAdjustment: money(isToll || lotEmpty ? 0 : difference),
    varianceValue: money(!isToll && lotEmpty ? difference : 0),
    tollCost: money(isToll ? batchCost : 0),
    resources,
  };
  return { cost, rates: stageRates, output, problems };
}
