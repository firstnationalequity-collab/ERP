// Cycle counting (core enhancement 4, owner 2026-12-03 "INV-05"; 0078).
//
// 1. Sheet (Warehouse Manager, inv.adjustment.request): every lot balance with stock at one location and / or of one
//    ABC class. The class is computed when the sheet is made from own-stock value per item (A: the items making the
//    first inv.abc.a_pct % of the value, B: up to inv.abc.b_pct %, C: the rest and customer-owned stock). Owner
//    2026-12-04: the sheet lists ALL lots with stock, whatever their status (quarantine, under test, approved, rejected,
//    hold, expired, ...). Counting never changes a lot's status: nothing here moves a lot.
// 2. Count (Storekeeper, inv.movement.post): quantities entered blind (the book quantity is hidden while the sheet is
//    OPEN from anyone without inv.adjustment.request), saved as often as needed; submit reads the book quantity of
//    every line at that moment and fixes the variance (COUNTED). No adjustable variance: the count CLOSES at once.
// 3. Proposal (Warehouse Manager): a COUNT_VARIANCE stock adjustment of the variances, dated the count day, submitted
//    to the approval matrix at once (ADJUSTMENT_PROPOSED). Posting it closes the count; cancelling it returns the
//    count to COUNTED. Nobody who counted approves it (adjustments.service).
//    A REJECTED lot is never adjusted (it leaves stock only by a witnessed DESTROY / RETURN_TO_VENDOR, rule 1): its
//    variance stays on the count for the record and is settled by that disposal (agent default 04-12, PENDING OWNER).
import { Decimal } from 'decimal.js';
import {
  CycleCountStatus,
  type AbcClass,
  type AdjustmentListQuery,
  type CreateCycleCountRequest,
  type CycleCountDto,
  type EnterCountsRequest,
  type LotStatus,
  type Page,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { userNames } from '../../core/access/access.service';
import { lotsByIds, positiveBalances, quantity } from '../../engines/inventory';
import { inventoryItemNames, inventoryLocations } from '../masters/inventory-refs.service';
import { assertStockLocation } from '../masters/stock-refs.service';
import { APPROVE_KEY, insertDraft, registerCountHooks, REQUEST_KEY, submitInTx } from './adjustments.service';
import { abcThresholds } from './inventory.settings';
import * as repo from './inventory.repo';

export const COUNT_TABLE = 'inv.cycle_counts';
export const COUNT_DOC_TYPE = 'CYCLE_COUNT';
export const COUNT_KEY = 'inv.movement.post';

export const CycleCountMoves = defineTransitions<CycleCountStatus>({
  entityTable: COUNT_TABLE,
  statuses: CycleCountStatus,
  moves: [
    { from: null, to: 'OPEN', permission: REQUEST_KEY },
    { from: 'OPEN', to: 'COUNTED', permission: COUNT_KEY },
    { from: 'COUNTED', to: 'CLOSED', permission: COUNT_KEY }, // no variance: closed at submit
    { from: 'COUNTED', to: 'ADJUSTMENT_PROPOSED', permission: REQUEST_KEY },
    { from: 'ADJUSTMENT_PROPOSED', to: 'CLOSED', permission: APPROVE_KEY }, // its adjustment was posted
    { from: 'ADJUSTMENT_PROPOSED', to: 'COUNTED', permission: REQUEST_KEY, reasonRequired: true }, // its adjustment was cancelled
    { from: 'OPEN', to: 'CANCELLED', permission: REQUEST_KEY, reasonRequired: true },
  ],
});

registerCountHooks({
  async countedBy(q, companyId, countId) {
    return (await repo.findCount(q, companyId, countId))?.countedBy ?? null;
  },
  async onAdjustmentPosted(tx, countId, actor) {
    await transition(tx, CycleCountMoves, { entityId: countId, to: 'CLOSED', actor });
  },
  async onAdjustmentCancelled(tx, countId, actor, reason) {
    const count = await repo.findCount(tx, actor.companyId, countId, true);
    if (count?.status === 'ADJUSTMENT_PROPOSED') await transition(tx, CycleCountMoves, { entityId: countId, to: 'COUNTED', actor, reason });
  },
});

/** A lot whose variance becomes an adjustment: never a REJECTED (or closed) lot (rule 1; see the file header). */
const adjustable = (status: LotStatus | undefined): boolean => status !== undefined && !['REJECTED', 'DESTROYED', 'RETURNED'].includes(status);

async function lockCount(tx: Tx, companyId: string, id: string): Promise<repo.CountRow> {
  const row = await repo.findCount(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Cycle count not found');
  return row;
}

function assertStatus(row: repo.CountRow, ...allowed: CycleCountStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(['CLOSED', 'CANCELLED'].includes(row.status) ? 'RECORD_LOCKED' : 'INVALID_TRANSITION', `Cycle count ${row.docNo} is ${row.status}`, {
      status: row.status,
    });
  }
}

/** ABC class per item from own-stock value (customer-owned stock counts as nothing): see the file header. */
export function abcClasses(valueByItem: Map<string, Decimal>, aPct: number, bPct: number): Map<string, AbcClass> {
  const total = [...valueByItem.values()].reduce((s, v) => s.plus(v), new Decimal(0));
  const out = new Map<string, AbcClass>();
  let before = new Decimal(0);
  for (const [itemId, value] of [...valueByItem].sort((x, y) => y[1].comparedTo(x[1]) || Number(x[0]) - Number(y[0]))) {
    const share = total.isZero() ? new Decimal(100) : before.times(100).div(total);
    out.set(itemId, value.isZero() ? 'C' : share.lt(aPct) ? 'A' : share.lt(bPct) ? 'B' : 'C');
    before = before.plus(value);
  }
  return out;
}

// ---------------------------------------------------------------- reading

async function toDtos(q: Queryable, auth: AuthContext, rows: repo.CountRow[], withLines: boolean): Promise<CycleCountDto[]> {
  const ids = rows.map((r) => r.id);
  const lines = await repo.countLinesOf(q, ids);
  const lots = withLines ? await lotsByIds(q, auth.companyId, lines.map((l) => l.lotId)) : new Map();
  const [items, locations, names, adjustments] = await Promise.all([
    inventoryItemNames(q, auth.companyId, [...lots.values()].map((l) => l.itemId)),
    inventoryLocations(q, auth.companyId, [...lines.map((l) => l.locationId), ...rows.flatMap((r) => (r.locationId ? [r.locationId] : []))]),
    userNames(q, rows.flatMap((r) => [r.createdBy, ...(r.countedBy ? [r.countedBy] : [])])),
    repo.adjustmentsOfCounts(q, ids),
  ]);
  const seesBook = auth.permissions.has(REQUEST_KEY);
  return rows.map((r) => {
    const mine = lines.filter((l) => l.countId === r.id);
    const variance = (l: repo.CountLineRow) => (l.systemQty !== null && l.countedQty !== null ? new Decimal(l.countedQty).minus(l.systemQty) : null);
    const adj = adjustments.find((a) => a.cycleCountId === r.id);
    return {
      id: r.id,
      docNo: r.docNo,
      locationId: r.locationId,
      locationCode: r.locationId ? (locations.get(r.locationId)?.code ?? '') : null,
      abcClass: r.abcClass,
      notes: r.notes,
      status: r.status,
      countedByName: r.countedBy ? (names.get(r.countedBy) ?? '') : null,
      countedAt: r.countedAt ? r.countedAt.toISOString() : null,
      adjustmentId: adj?.id ?? null,
      adjustmentDocNo: adj?.docNo ?? null,
      createdByName: names.get(r.createdBy) ?? '',
      createdAt: r.createdAt.toISOString(),
      lineCount: mine.length,
      varianceLines: mine.filter((l) => variance(l)?.isZero() === false).length,
      lines: withLines
        ? mine.map((l) => {
            const lot = lots.get(l.lotId);
            const item = lot ? items.get(lot.itemId) : undefined;
            const v = variance(l);
            return {
              id: l.id,
              lineNo: l.lineNo,
              lotId: l.lotId,
              lotNo: lot?.lotNo ?? '',
              lotStatus: lot?.status ?? null,
              itemCode: item?.code ?? '',
              itemName: item?.name ?? '',
              uomCode: item?.uomCode ?? '',
              locationId: l.locationId,
              locationCode: locations.get(l.locationId)?.code ?? '',
              abcClass: l.abcClass,
              sheetQty: r.status === 'OPEN' && !seesBook ? null : l.sheetQty,
              countedQty: l.countedQty,
              systemQty: l.systemQty,
              variance: v ? quantity(v) : null,
            };
          })
        : [],
    };
  });
}

export async function listCounts(auth: AuthContext, query: AdjustmentListQuery): Promise<Page<CycleCountDto>> {
  const { rows, total } = await repo.listCounts(db, auth.companyId, query.status, query.pageSize, (query.page - 1) * query.pageSize);
  return { items: await toDtos(db, auth, rows, false), total, page: query.page, pageSize: query.pageSize };
}

export async function getCount(auth: AuthContext, id: string): Promise<CycleCountDto> {
  const row = await repo.findCount(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Cycle count not found');
  return (await toDtos(db, auth, [row], true))[0]!;
}

// ---------------------------------------------------------------- writing

export async function createCount(auth: AuthContext, input: CreateCycleCountRequest): Promise<CycleCountDto> {
  const id = await withTransaction(txContext(auth, 'cycle count sheet'), async (tx) => {
    if (input.locationId) await assertStockLocation(tx, auth.companyId, input.locationId, false);
    const balances = await positiveBalances(tx, auth.companyId);
    const valueByItem = new Map<string, Decimal>();
    for (const b of balances) {
      const v = b.ownerType === 'CUSTOMER' ? new Decimal(0) : new Decimal(b.qty).times(b.unitCost);
      valueByItem.set(b.itemId, (valueByItem.get(b.itemId) ?? new Decimal(0)).plus(v));
    }
    const { aPct, bPct } = await abcThresholds(tx, auth.companyId);
    const classes = abcClasses(valueByItem, aPct, bPct);
    const picked = balances.filter(
      (b) => (!input.locationId || b.locationId === input.locationId) && (!input.abcClass || classes.get(b.itemId) === input.abcClass),
    );
    if (picked.length === 0) throw new AppError('VALIDATION_FAILED', 'No stock matches this location and class: nothing to count');
    const count = await repo.insertCount(tx, {
      docNo: await nextDocNo(tx, COUNT_DOC_TYPE, companyToday()),
      locationId: input.locationId ?? null,
      abcClass: input.abcClass ?? null,
      notes: input.notes?.trim() || null,
      status: 'OPEN',
    });
    await recordInitialStatus(tx, CycleCountMoves, { entityId: count.id, to: 'OPEN', actor: auth });
    await repo.insertCountLines(
      tx,
      picked.map((b, i) => ({
        countId: count.id,
        lineNo: i + 1,
        lotId: b.lotId,
        locationId: b.locationId,
        abcClass: classes.get(b.itemId) ?? 'C',
        sheetQty: b.qty,
      })),
    );
    return count.id;
  });
  return getCount(auth, id);
}

/** Counted quantities (blind), saved while the sheet is OPEN. */
export async function enterCounts(auth: AuthContext, id: string, input: EnterCountsRequest): Promise<CycleCountDto> {
  await withTransaction(txContext(auth, 'cycle count entry'), async (tx) => {
    const count = await lockCount(tx, auth.companyId, id);
    assertStatus(count, 'OPEN');
    const lines = new Map((await repo.countLinesOf(tx, [id], true)).map((l) => [l.id, l]));
    for (const e of input.lines) {
      if (!lines.has(e.lineId)) throw new AppError('VALIDATION_FAILED', `Line ${e.lineId} is not on count ${count.docNo}`, { lineId: e.lineId });
      await repo.setCountedQty(tx, e.lineId, new Decimal(e.countedQty).toFixed(4));
    }
  });
  return getCount(auth, id);
}

/** Submit the count: the book quantity of every line now, the variance fixed; no variance closes it. */
export async function submitCount(auth: AuthContext, id: string): Promise<CycleCountDto> {
  await withTransaction(txContext(auth, 'cycle count submitted'), async (tx) => {
    const count = await lockCount(tx, auth.companyId, id);
    assertStatus(count, 'OPEN');
    const lines = await repo.countLinesOf(tx, [id], true);
    const missing = lines.filter((l) => l.countedQty === null);
    if (missing.length) {
      throw new AppError('VALIDATION_FAILED', `${missing.length} line(s) of ${count.docNo} are not counted yet (count a missing lot as 0)`, {
        lines: missing.map((l) => l.lineNo),
      });
    }
    const book = new Map((await positiveBalances(tx, auth.companyId, lines.map((l) => l.lotId))).map((b) => [`${b.lotId}:${b.locationId}`, b.qty]));
    const lots = await lotsByIds(tx, auth.companyId, lines.map((l) => l.lotId));
    let variances = 0;
    for (const l of lines) {
      const systemQty = book.get(`${l.lotId}:${l.locationId}`) ?? '0.0000';
      await repo.setSystemQty(tx, l.id, systemQty);
      if (!new Decimal(l.countedQty!).equals(systemQty) && adjustable(lots.get(l.lotId)?.status)) variances += 1;
    }
    await transition(tx, CycleCountMoves, {
      entityId: id,
      to: 'COUNTED',
      actor: auth,
      alsoSet: { counted_by: auth.userId, counted_at: new Date().toISOString() },
    });
    if (variances === 0) await transition(tx, CycleCountMoves, { entityId: id, to: 'CLOSED', actor: auth, reason: 'No variance to adjust' });
  });
  return getCount(auth, id);
}

/** A COUNT_VARIANCE adjustment of the variances, submitted to the approval matrix at once. */
export async function proposeAdjustment(auth: AuthContext, id: string): Promise<CycleCountDto> {
  await withTransaction(txContext(auth, 'cycle count adjustment proposal'), async (tx) => {
    const count = await lockCount(tx, auth.companyId, id);
    assertStatus(count, 'COUNTED');
    const all = await repo.countLinesOf(tx, [id]);
    const lots = await lotsByIds(tx, auth.companyId, all.map((l) => l.lotId));
    const lines = all.flatMap((l) => {
      const v = new Decimal(l.countedQty!).minus(l.systemQty!);
      return v.isZero() || !adjustable(lots.get(l.lotId)?.status) ? [] : [{ lotId: l.lotId, locationId: l.locationId, direction: v.gt(0) ? ('IN' as const) : ('OUT' as const), qty: v.abs().toFixed(4) }];
    });
    if (lines.length === 0) {
      throw new AppError('VALIDATION_FAILED', `${count.docNo} has no variance to adjust (a REJECTED lot's variance is settled by its witnessed disposal)`);
    }
    // Dated the day it was counted (never after the company's today).
    const today = companyToday();
    const countedDay = count.countedAt ? count.countedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' }) : today;
    const countDay = countedDay < today ? countedDay : today;
    const adjustmentId = await insertDraft(tx, auth, {
      adjustmentDate: countDay,
      reasonCode: 'COUNT_VARIANCE',
      notes: `Cycle count ${count.docNo}`,
      cycleCountId: count.id,
      lines,
    });
    await submitInTx(tx, auth, adjustmentId);
    await transition(tx, CycleCountMoves, { entityId: id, to: 'ADJUSTMENT_PROPOSED', actor: auth });
  });
  return getCount(auth, id);
}

export async function cancelCount(auth: AuthContext, id: string, reason: string): Promise<CycleCountDto> {
  await withTransaction(txContext(auth, `cancel cycle count: ${reason}`), async (tx) => {
    const count = await lockCount(tx, auth.companyId, id);
    assertStatus(count, 'OPEN');
    await transition(tx, CycleCountMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
  });
  return getCount(auth, id);
}

