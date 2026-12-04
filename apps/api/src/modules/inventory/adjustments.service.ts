// Stock adjustments (core enhancement 4, owner 2026-12-03 "INV-04": reason codes and value-based approval; 0078).
//
// The Warehouse Manager (inv.adjustment.request) drafts an adjustment: a date (not in the future), one reason code and
// lines (lot, location, IN / OUT, quantity). DAMAGED / SPILLAGE / LOSS_THEFT only take stock out, FOUND_STOCK only
// brings it in; COUNT_VARIANCE comes only from a cycle count (cycle-counts.service). Submit measures the absolute PKR
// value of the lines at each lot's unit cost (customer-owned stock 0, rule 12) and starts the approval matrix
// STOCK_ADJUSTMENT on it (bands by value: Finance Manager, plus the CFO above the band). When any line is of a GMP item
// type (RM, PM, API, EXCIPIENT, BULK, FG) the rule set STOCK_ADJUSTMENT_GMP (QA Manager) joins step 1 (owner
// 2026-12-04; the DB re-checks at POSTED, 0089). The last approver (inv.adjustment.approve; never the requester, the submitter
// or the person who counted) posts it in the same transaction: an ADJUSTMENT_IN / ADJUSTMENT_OUT movement per line
// through engines/inventory (lot status, free stock and an open period are checked there) and the STOCK_ADJUSTMENT
// journal through engines/posting (Inventory against Inventory gain / loss). A rejection returns it to DRAFT. A posted
// adjustment never changes: a correction is a new adjustment.
import { Decimal } from 'decimal.js';
import {
  GmpItemTypes,
  StockAdjustmentStatus,
  type AdjustmentListQuery,
  type LotStockLookupDto,
  type Page,
  type StockAdjustmentDto,
  type StockAdjustmentReason,
  type StockAdjustmentRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition, type Actor } from '../../core/transition/transition';
import { cancelApproval, latestApprovalIds, registerApprovalHandler, startApproval } from '../../core/approvals/approvals.service';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { lotIdsMatching, lotsByIds, lotStock, money, postMovement, type Lot, type PostedMovement } from '../../engines/inventory';
import { journalsOfSource, postStockJournal } from '../../engines/posting';
import { assertStockLocation } from '../masters/stock-refs.service';
import { inventoryItemNames, inventoryItemTypes, inventoryLocations } from '../masters/inventory-refs.service';
import * as repo from './inventory.repo';

export const ADJUSTMENT_TABLE = 'inv.stock_adjustments';
/** Number series, approval matrix doc type and the movements' / journal's source document type. */
export const ADJUSTMENT_DOC_TYPE = 'STOCK_ADJUSTMENT';
export const REQUEST_KEY = 'inv.adjustment.request';
export const APPROVE_KEY = 'inv.adjustment.approve';
/** Rule set (measure NONE) joined to step 1 when the adjustment touches a GMP item type (owner 2026-12-04). */
export const ADJUSTMENT_GMP_RULES = 'STOCK_ADJUSTMENT_GMP';

export const StockAdjustmentMoves = defineTransitions<StockAdjustmentStatus>({
  entityTable: ADJUSTMENT_TABLE,
  statuses: StockAdjustmentStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: REQUEST_KEY },
    { from: 'DRAFT', to: 'PENDING_APPROVAL', permission: REQUEST_KEY },
    { from: 'PENDING_APPROVAL', to: 'DRAFT', permission: APPROVE_KEY, reasonRequired: true },
    { from: 'PENDING_APPROVAL', to: 'POSTED', permission: APPROVE_KEY },
    { from: 'DRAFT', to: 'CANCELLED', permission: REQUEST_KEY, reasonRequired: true },
    { from: 'PENDING_APPROVAL', to: 'CANCELLED', permission: REQUEST_KEY, reasonRequired: true },
  ],
});

/** Reasons that only take stock out / only bring it in (the DB re-checks, 0078). */
const OUT_ONLY: readonly StockAdjustmentReason[] = ['DAMAGED', 'SPILLAGE', 'LOSS_THEFT'];
const IN_ONLY: readonly StockAdjustmentReason[] = ['FOUND_STOCK'];

export interface AdjustmentLineValues {
  lotId: string;
  locationId: string;
  direction: 'IN' | 'OUT';
  qty: string;
}

/** Hooks a cycle count registers so its adjustment can move it (cycle-counts.service; avoids an import cycle). */
export interface CountHooks {
  countedBy(q: Queryable, companyId: string, countId: string): Promise<string | null>;
  onAdjustmentPosted(tx: Tx, countId: string, actor: Actor): Promise<void>;
  onAdjustmentCancelled(tx: Tx, countId: string, actor: Actor, reason: string): Promise<void>;
}
let countHooks: CountHooks | null = null;
export function registerCountHooks(hooks: CountHooks): void {
  countHooks = hooks;
}
const hooks = (): CountHooks => {
  if (!countHooks) throw new Error('cycle count hooks are not registered');
  return countHooks;
};

async function lockAdjustment(tx: Tx, companyId: string, id: string): Promise<repo.AdjustmentRow> {
  const row = await repo.findAdjustment(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Stock adjustment not found');
  return row;
}

function assertStatus(row: repo.AdjustmentRow, ...allowed: StockAdjustmentStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(['POSTED', 'CANCELLED'].includes(row.status) ? 'RECORD_LOCKED' : 'INVALID_TRANSITION', `Stock adjustment ${row.docNo} is ${row.status}`, {
      status: row.status,
    });
  }
}

/**
 * Checks the lines against the lots and locations as they are now; returns the lots. Out of stock is checked again
 * by the engine when the adjustment is posted.
 */
export async function checkLines(q: Queryable, companyId: string, reason: StockAdjustmentReason, lines: AdjustmentLineValues[]): Promise<Map<string, Lot>> {
  const lots = await lotsByIds(q, companyId, lines.map((l) => l.lotId));
  const seen = new Set<string>();
  for (const [i, l] of lines.entries()) {
    const n = i + 1;
    const lot = lots.get(l.lotId);
    if (!lot) throw new AppError('VALIDATION_FAILED', `Line ${n}: unknown lot`, { line: n });
    const key = `${l.lotId}:${l.locationId}`;
    if (seen.has(key)) throw new AppError('VALIDATION_FAILED', `Line ${n}: lot ${lot.lotNo} at this location is on the adjustment twice`, { line: n });
    seen.add(key);
    if (OUT_ONLY.includes(reason) && l.direction !== 'OUT') throw new AppError('VALIDATION_FAILED', `A ${reason} adjustment only takes stock out (line ${n})`, { line: n });
    if (IN_ONLY.includes(reason) && l.direction !== 'IN') throw new AppError('VALIDATION_FAILED', `A ${reason} adjustment only brings stock in (line ${n})`, { line: n });
    if (['REJECTED', 'DESTROYED', 'RETURNED'].includes(lot.status)) {
      throw new AppError('INVALID_TRANSITION', `Lot ${lot.lotNo} is ${lot.status}; a rejected lot is destroyed or returned, never adjusted (line ${n})`, {
        line: n,
        status: lot.status,
      });
    }
    await assertStockLocation(q, companyId, l.locationId, l.direction === 'IN');
    if (l.direction === 'OUT') {
      const held = (await lotStock(q, companyId, lot.id)).find((b) => b.locationId === l.locationId)?.qty ?? '0';
      if (new Decimal(l.qty).gt(held)) {
        throw new AppError('INSUFFICIENT_STOCK', `Line ${n}: lot ${lot.lotNo} holds ${held} at this location; ${new Decimal(l.qty).toFixed(4)} cannot be taken out`, {
          line: n,
          available: held,
        });
      }
    }
  }
  return lots;
}

/** Absolute PKR value of the lines at each lot's unit cost; customer-owned stock is worth nothing here (rule 12). */
function valueOf(lines: AdjustmentLineValues[], lots: Map<string, Lot>): Decimal {
  return lines.reduce((s, l) => {
    const lot = lots.get(l.lotId)!;
    return lot.ownerType === 'CUSTOMER' ? s : s.plus(money(new Decimal(l.qty).times(lot.unitCost)));
  }, new Decimal(0));
}

// ---------------------------------------------------------------- approval hooks (approval matrix STOCK_ADJUSTMENT)

registerApprovalHandler(ADJUSTMENT_DOC_TYPE, {
  async assertMayApprove(tx, approval, actor) {
    const a = await lockAdjustment(tx, actor.companyId, approval.docId);
    const counter = a.cycleCountId ? await hooks().countedBy(tx, actor.companyId, a.cycleCountId) : null;
    if ([a.createdBy, a.submittedBy, counter].includes(actor.userId)) {
      throw new AppError('SEGREGATION_OF_DUTIES', 'Whoever requests, submits or counted a stock adjustment cannot approve it', {
        rule: 'adjustment requester ≠ approver',
      });
    }
  },
  async onApproved(tx, approval, actor) {
    const a = await lockAdjustment(tx, actor.companyId, approval.docId);
    assertStatus(a, 'PENDING_APPROVAL');
    const lines = await repo.adjustmentLinesOf(tx, [a.id]);
    const movements: PostedMovement[] = [];
    for (const l of lines) {
      const m = await postMovement(tx, actor, {
        type: l.direction === 'IN' ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT',
        lotId: l.lotId,
        locationId: l.locationId,
        qty: l.qty,
        date: a.adjustmentDate,
        reasonCode: a.reasonCode,
        refDocType: ADJUSTMENT_DOC_TYPE,
        refDocId: a.id,
      });
      await repo.setLineMovement(tx, l.id, m.id);
      movements.push(m);
    }
    await postStockJournal(tx, actor, { movements, narration: `Stock adjustment ${a.docNo} (${a.reasonCode})${a.notes ? `: ${a.notes}` : ''}`.slice(0, 500) });
    await transition(tx, StockAdjustmentMoves, {
      entityId: a.id,
      to: 'POSTED',
      actor,
      alsoSet: { posted_by: actor.userId, posted_at: new Date().toISOString() },
    });
    if (a.cycleCountId) await hooks().onAdjustmentPosted(tx, a.cycleCountId, actor);
  },
  async onRejected(tx, approval, actor, reason) {
    const a = await lockAdjustment(tx, actor.companyId, approval.docId);
    await transition(tx, StockAdjustmentMoves, { entityId: a.id, to: 'DRAFT', actor, reason });
  },
});

// ---------------------------------------------------------------- reading

async function toDtos(q: Queryable, auth: AuthContext, rows: repo.AdjustmentRow[]): Promise<StockAdjustmentDto[]> {
  const ids = rows.map((r) => r.id);
  const lines = await repo.adjustmentLinesOf(q, ids);
  const lots = await lotsByIds(q, auth.companyId, lines.map((l) => l.lotId));
  const [items, locations, names, approvals, counts] = await Promise.all([
    inventoryItemNames(q, auth.companyId, [...lots.values()].map((l) => l.itemId)),
    inventoryLocations(q, auth.companyId, lines.map((l) => l.locationId)),
    userNames(q, rows.flatMap((r) => [r.createdBy, r.submittedBy, r.postedBy].filter((u): u is string => u !== null))),
    latestApprovalIds(q, auth.companyId, ADJUSTMENT_TABLE, ids),
    repo.countsByIds(q, auth.companyId, rows.flatMap((r) => (r.cycleCountId ? [r.cycleCountId] : []))),
  ]);
  const journals = new Map(
    await Promise.all(
      rows.filter((r) => r.status === 'POSTED').map(async (r) => [r.id, await journalsOfSource(q, auth.companyId, ADJUSTMENT_DOC_TYPE, r.id)] as const),
    ),
  );
  const seesValue = auth.permissions.has('fin.costing.view') || auth.permissions.has(APPROVE_KEY);
  const name = (u: string | null) => (u ? (names.get(u) ?? '') : null);
  return rows.map((r) => ({
    id: r.id,
    docNo: r.docNo,
    adjustmentDate: r.adjustmentDate,
    reasonCode: r.reasonCode,
    notes: r.notes,
    cycleCountId: r.cycleCountId,
    cycleCountDocNo: counts.find((c) => c.id === r.cycleCountId)?.docNo ?? null,
    valuePkr: seesValue ? r.valuePkr : null,
    status: r.status,
    approvalId: approvals.get(r.id) ?? null,
    createdByName: names.get(r.createdBy) ?? '',
    createdAt: r.createdAt.toISOString(),
    submittedByName: name(r.submittedBy),
    postedByName: name(r.postedBy),
    postedAt: r.postedAt ? r.postedAt.toISOString() : null,
    journalDocNo: journals.get(r.id)?.find((j) => j.reversalOf === null)?.docNo ?? null,
    lines: lines
      .filter((l) => l.adjustmentId === r.id)
      .map((l) => {
        const lot = lots.get(l.lotId);
        const item = lot ? items.get(lot.itemId) : undefined;
        const customerOwned = lot?.ownerType === 'CUSTOMER';
        return {
          id: l.id,
          lineNo: l.lineNo,
          lotId: l.lotId,
          lotNo: lot?.lotNo ?? '',
          itemCode: item?.code ?? '',
          itemName: item?.name ?? '',
          uomCode: item?.uomCode ?? '',
          locationId: l.locationId,
          locationCode: locations.get(l.locationId)?.code ?? '',
          direction: l.direction,
          qty: l.qty,
          value: seesValue && lot ? (customerOwned ? '0.00' : money(new Decimal(l.qty).times(lot.unitCost))) : null,
          customerOwned,
          movementId: l.movementId,
        };
      }),
  }));
}

export async function listAdjustments(auth: AuthContext, query: AdjustmentListQuery): Promise<Page<StockAdjustmentDto>> {
  const { rows, total } = await repo.listAdjustments(db, auth.companyId, query.status, query.pageSize, (query.page - 1) * query.pageSize);
  return { items: await toDtos(db, auth, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getAdjustment(auth: AuthContext, id: string): Promise<StockAdjustmentDto> {
  const row = await repo.findAdjustment(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Stock adjustment not found');
  return (await toDtos(db, auth, [row]))[0]!;
}

/** For the form: lots whose number contains `search`, with their stock per location. */
export async function lotStockLookup(auth: AuthContext, search: string): Promise<LotStockLookupDto[]> {
  const term = search.trim();
  if (term.length < 2) return [];
  const ids = (await lotIdsMatching(db, auth.companyId, term)).slice(0, 25);
  const lots = await lotsByIds(db, auth.companyId, ids);
  const rows = (await Promise.all([...lots.values()].map(async (lot) => (await lotStock(db, auth.companyId, lot.id)).map((b) => ({ lot, ...b }))))).flat();
  const [items, locations] = await Promise.all([
    inventoryItemNames(db, auth.companyId, [...lots.values()].map((l) => l.itemId)),
    inventoryLocations(db, auth.companyId, rows.map((r) => r.locationId)),
  ]);
  return rows.map(({ lot, locationId, qty }) => ({
    lotId: lot.id,
    lotNo: lot.lotNo,
    itemCode: items.get(lot.itemId)?.code ?? '',
    itemName: items.get(lot.itemId)?.name ?? '',
    uomCode: items.get(lot.itemId)?.uomCode ?? '',
    status: lot.status,
    locationId,
    locationCode: locations.get(locationId)?.code ?? '',
    qty,
  }));
}

// ---------------------------------------------------------------- writing

function assertDate(date: string): void {
  if (date > companyToday()) throw new AppError('VALIDATION_FAILED', 'The adjustment date cannot be in the future', { field: 'adjustmentDate' });
}

/** Creates a DRAFT adjustment (also used by a cycle count proposal, with COUNT_VARIANCE and its count). */
export async function insertDraft(
  tx: Tx,
  actor: Actor,
  input: { adjustmentDate: string; reasonCode: StockAdjustmentReason; notes: string | null; cycleCountId: string | null; lines: AdjustmentLineValues[] },
): Promise<string> {
  assertDate(input.adjustmentDate);
  await checkLines(tx, actor.companyId, input.reasonCode, input.lines);
  const row = await repo.insertAdjustment(tx, {
    docNo: await nextDocNo(tx, ADJUSTMENT_DOC_TYPE, input.adjustmentDate),
    adjustmentDate: input.adjustmentDate,
    reasonCode: input.reasonCode,
    notes: input.notes,
    cycleCountId: input.cycleCountId,
    status: 'DRAFT',
  });
  await recordInitialStatus(tx, StockAdjustmentMoves, { entityId: row.id, to: 'DRAFT', actor });
  await repo.replaceAdjustmentLines(tx, row.id, input.lines);
  return row.id;
}

export async function createAdjustment(auth: AuthContext, input: StockAdjustmentRequest): Promise<StockAdjustmentDto> {
  const id = await withTransaction(txContext(auth, 'draft stock adjustment'), (tx) =>
    insertDraft(tx, auth, {
      adjustmentDate: input.adjustmentDate,
      reasonCode: input.reasonCode as StockAdjustmentReason,
      notes: input.notes?.trim() || null,
      cycleCountId: null,
      lines: input.lines,
    }),
  );
  return getAdjustment(auth, id);
}

export async function updateAdjustment(auth: AuthContext, id: string, input: StockAdjustmentRequest): Promise<StockAdjustmentDto> {
  await withTransaction(txContext(auth, 'edit stock adjustment'), async (tx) => {
    const row = await lockAdjustment(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT');
    if (row.cycleCountId) {
      throw new AppError('VALIDATION_FAILED', `${row.docNo} comes from a cycle count: its lines are the count's variances; cancel it instead`);
    }
    assertDate(input.adjustmentDate);
    const reasonCode = input.reasonCode as StockAdjustmentReason;
    await checkLines(tx, auth.companyId, reasonCode, input.lines);
    await repo.updateAdjustment(tx, id, { adjustmentDate: input.adjustmentDate, reasonCode, notes: input.notes?.trim() || null });
    await repo.replaceAdjustmentLines(tx, id, input.lines);
  });
  return getAdjustment(auth, id);
}

/** Submit: value measured at the lots' unit cost now; approval matrix STOCK_ADJUSTMENT on it. */
export async function submitInTx(tx: Tx, actor: Actor, id: string): Promise<void> {
  const row = await lockAdjustment(tx, actor.companyId, id);
  assertStatus(row, 'DRAFT');
  assertDate(row.adjustmentDate);
  const lines: AdjustmentLineValues[] = (await repo.adjustmentLinesOf(tx, [id])).map((l) => ({ lotId: l.lotId, locationId: l.locationId, direction: l.direction, qty: l.qty }));
  if (lines.length === 0) throw new AppError('VALIDATION_FAILED', `${row.docNo} has no lines`);
  const lots = await checkLines(tx, actor.companyId, row.reasonCode, lines);
  const value = valueOf(lines, lots).toFixed(2);
  await repo.updateAdjustment(tx, id, { valuePkr: value });
  await transition(tx, StockAdjustmentMoves, {
    entityId: id,
    to: 'PENDING_APPROVAL',
    actor,
    alsoSet: { submitted_by: actor.userId, submitted_at: new Date().toISOString() },
  });
  const types = await inventoryItemTypes(tx, actor.companyId, [...lots.values()].map((l) => l.itemId));
  const gmp = [...types.values()].some((t) => GmpItemTypes.includes(t));
  await startApproval(tx, actor, {
    docType: ADJUSTMENT_DOC_TYPE,
    docTable: ADJUSTMENT_TABLE,
    docId: id,
    docNo: row.docNo,
    value: { measure: 'AMOUNT_PKR', amount: value },
    withRulesOf: gmp ? [ADJUSTMENT_GMP_RULES] : [],
  });
}

export async function submitAdjustment(auth: AuthContext, id: string): Promise<StockAdjustmentDto> {
  await withTransaction(txContext(auth, 'submit stock adjustment'), (tx) => submitInTx(tx, auth, id));
  return getAdjustment(auth, id);
}

export async function cancelAdjustment(auth: AuthContext, id: string, reason: string): Promise<StockAdjustmentDto> {
  await withTransaction(txContext(auth, `cancel stock adjustment: ${reason}`), async (tx) => {
    const row = await lockAdjustment(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT', 'PENDING_APPROVAL');
    if (row.status === 'PENDING_APPROVAL') await cancelApproval(tx, auth, ADJUSTMENT_TABLE, id, reason);
    await transition(tx, StockAdjustmentMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
    if (row.cycleCountId) await hooks().onAdjustmentCancelled(tx, row.cycleCountId, auth, reason);
  });
  return getAdjustment(auth, id);
}
