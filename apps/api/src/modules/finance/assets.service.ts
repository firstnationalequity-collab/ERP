// Fixed assets (owner 2026-12-04, FIN-06; 0091).
//
// Finance keeps the asset categories (fin.master.manage): method STRAIGHT_LINE (annual rate × (cost − residual value))
// or REDUCING_BALANCE (annual rate × net book value at the start of the month), the annual rate, and the category's own
// cost, accumulated depreciation and depreciation expense accounts. The Accountant (fin.asset.manage) registers an asset
// (DRAFT), capitalises it (ACTIVE; ASSET_ACQUISITION Dr cost / Cr accumulated depreciation brought in / Cr fixed asset
// clearing) and runs depreciation once per month: the run for a fiscal period depreciates every ACTIVE asset for each
// month from its depreciation start (or the month after the last month depreciated) up to the period's month, one line
// per asset and month (a monthly charge is 1/12 of the annual one, rounded to paisa, never below the residual value),
// and posts one DEPRECIATION journal on the period's last day (Dr expense / Cr accumulated depreciation per category).
// A second run for the same month returns the first (idempotent). A Finance Manager reverses the latest run
// (fin.asset.reverse, e-signature REVERSED) and disposes of an asset (fin.asset.dispose, e-signature APPROVED):
// ASSET_DISPOSAL Dr accumulated depreciation, Dr Bank (proceeds), Dr loss / Cr gain, Cr cost. The DB re-checks it all.
import { Decimal } from 'decimal.js';
import {
  FixedAssetStatus,
  type AssetCategoryDto,
  type AssetCategoryRequest,
  type CapitaliseAssetRequest,
  type DepreciationMethod,
  type DepreciationRunDto,
  type DepreciationRunListQuery,
  type DisposeAssetRequest,
  type FixedAssetDto,
  type FixedAssetListQuery,
  type FixedAssetRequest,
  type Page,
  type ReverseDepreciationRunRequest,
} from '@albert/shared';
import { db, withTransaction, type Queryable, type Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { nextDocNo } from '../../core/settings/numbering.service';
import { periodById } from '../../core/settings/periods.service';
import { userNames } from '../../core/access/access.service';
import { journalsOfSource, postJournal, reverseJournal, type JournalLineInput } from '../../engines/posting';
import { assertPurchVendor, purchVendors } from '../masters/purch-refs.service';
import * as repo from './assets.repo';

export const ASSET_TABLE = 'fin.fixed_assets';
export const RUN_TABLE = 'fin.depreciation_runs';
export const ASSET_DOC_TYPE = 'FIXED_ASSET';
export const ASSET_SOURCE = 'FIXED_ASSET';
export const RUN_SOURCE = 'DEPRECIATION_RUN';
export const ASSET_MANAGE = 'fin.asset.manage';
export const ASSET_DISPOSE = 'fin.asset.dispose';
export const ASSET_REVERSE = 'fin.asset.reverse';
export const CATEGORY_MANAGE = 'fin.master.manage';

export const AssetMoves = defineTransitions<FixedAssetStatus>({
  entityTable: ASSET_TABLE,
  statuses: FixedAssetStatus,
  moves: [
    { from: null, to: 'DRAFT', permission: ASSET_MANAGE },
    { from: 'DRAFT', to: 'ACTIVE', permission: ASSET_MANAGE },
    { from: 'DRAFT', to: 'CANCELLED', permission: ASSET_MANAGE, reasonRequired: true },
    { from: 'ACTIVE', to: 'DISPOSED', permission: ASSET_DISPOSE, esign: ['APPROVED'], reasonRequired: true },
  ],
});

export const RunMoves = defineTransitions<'POSTED' | 'REVERSED'>({
  entityTable: RUN_TABLE,
  statuses: ['POSTED', 'REVERSED'],
  moves: [
    { from: null, to: 'POSTED', permission: ASSET_MANAGE },
    { from: 'POSTED', to: 'REVERSED', permission: ASSET_REVERSE, esign: ['REVERSED'], reasonRequired: true },
  ],
});

const D = (v: Decimal.Value) => new Decimal(v);
const m2 = (v: Decimal.Value) => D(v).toFixed(2);

// ---------------------------------------------------------------- depreciation arithmetic

/** First day of the month of a date (YYYY-MM-DD). */
export const monthOf = (date: string): string => `${date.slice(0, 7)}-01`;

/** Months from `from` to `to` inclusive (first days). */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (;;) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    if (key > end) return out;
    out.push(`${key}-01`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
}

export const nextMonth = (month: string): string => {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};

export interface DepreciationBasis {
  method: DepreciationMethod;
  ratePct: string;
  cost: string;
  residualValue: string;
}

/** One month's charge given the accumulated depreciation before it: 1/12 of the annual charge, rounded, capped. */
export function monthlyCharge(b: DepreciationBasis, accumulated: Decimal.Value): Decimal {
  const remaining = D(b.cost).minus(b.residualValue).minus(accumulated);
  if (remaining.lte(0)) return D(0);
  const base = b.method === 'STRAIGHT_LINE' ? D(b.cost).minus(b.residualValue) : D(b.cost).minus(accumulated);
  const charge = base.mul(b.ratePct).div(100).div(12).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return Decimal.min(charge, remaining);
}

/** The charges month by month from `from` to `to`, starting from `accumulated`. */
export function schedule(b: DepreciationBasis, accumulated: Decimal.Value, from: string, to: string): { month: string; amount: Decimal }[] {
  let acc = D(accumulated);
  const out: { month: string; amount: Decimal }[] = [];
  for (const month of monthsBetween(from, to)) {
    const amount = monthlyCharge(b, acc);
    if (amount.lte(0)) break;
    out.push({ month, amount });
    acc = acc.plus(amount);
  }
  return out;
}

// ---------------------------------------------------------------- categories

async function categoryDtos(q: Queryable, rows: repo.AssetCategoryRow[]): Promise<AssetCategoryDto[]> {
  const [codes, inUse] = await Promise.all([
    repo.accountCodes(q, rows.flatMap((r) => [r.costAccountId, r.accumAccountId, r.expenseAccountId])),
    repo.categoriesInUse(q, rows.map((r) => r.id)),
  ]);
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    name: r.name,
    method: r.method,
    ratePct: r.ratePct,
    costAccountId: r.costAccountId,
    costAccountCode: codes.get(r.costAccountId)?.code ?? '',
    accumAccountId: r.accumAccountId,
    accumAccountCode: codes.get(r.accumAccountId)?.code ?? '',
    expenseAccountId: r.expenseAccountId,
    expenseAccountCode: codes.get(r.expenseAccountId)?.code ?? '',
    isActive: r.isActive,
    isPlaceholder: r.isPlaceholder,
    inUse: inUse.has(r.id),
  }));
}

export async function listCategories(auth: AuthContext): Promise<AssetCategoryDto[]> {
  return categoryDtos(db, await repo.listCategories(db, auth.companyId));
}

async function getCategory(auth: AuthContext, id: string): Promise<AssetCategoryDto> {
  const row = await repo.findCategory(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Asset category not found');
  return (await categoryDtos(db, [row]))[0]!;
}

async function checkCategoryAccounts(q: Queryable, input: AssetCategoryRequest): Promise<void> {
  const codes = await repo.accountCodes(q, [input.costAccountId, input.accumAccountId, input.expenseAccountId]);
  for (const [field, id] of [['costAccountId', input.costAccountId], ['accumAccountId', input.accumAccountId], ['expenseAccountId', input.expenseAccountId]] as const) {
    if (!codes.has(id)) throw new AppError('VALIDATION_FAILED', 'Account not found', { field });
  }
  if (input.costAccountId === input.accumAccountId) {
    throw new AppError('VALIDATION_FAILED', 'Cost and accumulated depreciation are two different accounts', { field: 'accumAccountId' });
  }
}

const categoryValues = (input: AssetCategoryRequest) => ({
  code: input.code,
  name: input.name.trim(),
  method: input.method,
  ratePct: D(input.ratePct).toFixed(4),
  costAccountId: input.costAccountId,
  accumAccountId: input.accumAccountId,
  expenseAccountId: input.expenseAccountId,
});

export async function createCategory(auth: AuthContext, input: AssetCategoryRequest): Promise<AssetCategoryDto> {
  const id = await withTransaction(txContext(auth, 'add asset category'), async (tx) => {
    await checkCategoryAccounts(tx, input);
    return (await repo.insertCategory(tx, categoryValues(input))).id;
  });
  return getCategory(auth, id);
}

export async function updateCategory(auth: AuthContext, id: string, input: AssetCategoryRequest): Promise<AssetCategoryDto> {
  await withTransaction(txContext(auth, 'edit asset category'), async (tx) => {
    const row = await repo.findCategory(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'Asset category not found');
    await checkCategoryAccounts(tx, input);
    const next = categoryValues(input);
    const used = (await repo.categoriesInUse(tx, [id])).has(id);
    if (
      used &&
      (next.method !== row.method || !D(next.ratePct).eq(row.ratePct) || next.costAccountId !== row.costAccountId ||
        next.accumAccountId !== row.accumAccountId || next.expenseAccountId !== row.expenseAccountId)
    ) {
      throw new AppError('IN_USE', `Category ${row.code} has capitalised assets; its method, rate and accounts no longer change (add a new category)`);
    }
    await repo.updateCategory(tx, id, { ...next, isPlaceholder: false });
  });
  return getCategory(auth, id);
}

export async function setCategoryActive(auth: AuthContext, id: string, active: boolean, reason?: string): Promise<AssetCategoryDto> {
  await withTransaction(txContext(auth, `${active ? 'activate' : 'deactivate'} asset category${reason ? `: ${reason}` : ''}`), async (tx) => {
    const row = await repo.findCategory(tx, auth.companyId, id, true);
    if (!row) throw new AppError('NOT_FOUND', 'Asset category not found');
    await repo.updateCategory(tx, id, { isActive: active });
  });
  return getCategory(auth, id);
}

// ---------------------------------------------------------------- assets: reading

async function assetDtos(q: Queryable, companyId: string, rows: repo.FixedAssetRow[]): Promise<FixedAssetDto[]> {
  const ids = rows.map((r) => r.id);
  const [categories, lines, vendors] = await Promise.all([
    repo.listCategories(q, companyId),
    repo.linesOfAssets(q, ids),
    purchVendors(q, companyId, rows.flatMap((r) => (r.vendorId ? [r.vendorId] : []))),
  ]);
  const cats = new Map(categories.map((c) => [c.id, c]));
  const names = await userNames(q, [...rows.map((r) => r.createdBy), ...rows.flatMap((r) => (r.disposedBy ? [r.disposedBy] : []))]);
  const journals = new Map((await Promise.all(ids.map((id) => journalsOfSource(q, companyId, ASSET_SOURCE, id)))).flat().map((j) => [j.id, j.docNo]));
  return rows.map((r) => {
    const c = cats.get(r.categoryId)!;
    const mine = lines.filter((l) => l.assetId === r.id);
    const posted = mine.filter((l) => l.runStatus === 'POSTED');
    const accumulated = posted.reduce((s, l) => s.plus(l.amount), D(r.openingAccumulated));
    return {
      id: r.id,
      docNo: r.docNo,
      name: r.name,
      categoryId: r.categoryId,
      categoryCode: c.code,
      categoryName: c.name,
      method: c.method,
      ratePct: c.ratePct,
      location: r.location,
      serialNo: r.serialNo,
      vendorId: r.vendorId,
      vendorName: r.vendorId ? (vendors.get(r.vendorId)?.name ?? null) : null,
      acquisitionDate: r.acquisitionDate,
      inServiceDate: r.inServiceDate,
      depreciationStart: r.depreciationStart,
      cost: r.cost,
      residualValue: r.residualValue,
      openingAccumulated: r.openingAccumulated,
      accumulated: m2(accumulated),
      netBookValue: r.status === 'DISPOSED' ? '0.00' : m2(D(r.cost).minus(accumulated)),
      depreciatedTo: posted.length ? posted[posted.length - 1]!.month : null,
      notes: r.notes,
      status: r.status,
      capitalisationDate: r.capitalisationDate,
      acquisitionJournalId: r.acquisitionJournalId,
      acquisitionJournalDocNo: r.acquisitionJournalId ? (journals.get(r.acquisitionJournalId) ?? null) : null,
      disposalDate: r.disposalDate,
      disposalProceeds: r.disposalProceeds,
      accumulatedAtDisposal: r.accumulatedAtDisposal,
      disposalGain: r.disposalGain,
      disposalReason: r.disposalReason,
      disposalJournalId: r.disposalJournalId,
      disposalJournalDocNo: r.disposalJournalId ? (journals.get(r.disposalJournalId) ?? null) : null,
      disposedByName: r.disposedBy ? (names.get(r.disposedBy) ?? '') : null,
      createdByName: names.get(r.createdBy) ?? '',
      depreciation: mine.map((l) => ({ runId: l.runId, month: l.month, amount: l.amount, runStatus: l.runStatus })),
    };
  });
}

export async function listAssets(auth: AuthContext, query: FixedAssetListQuery): Promise<Page<FixedAssetDto>> {
  const { rows, total } = await repo.listAssets(db, auth.companyId, query, query.pageSize, (query.page - 1) * query.pageSize);
  return { items: await assetDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getAsset(auth: AuthContext, id: string): Promise<FixedAssetDto> {
  const row = await repo.findAsset(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Fixed asset not found');
  return (await assetDtos(db, auth.companyId, [row]))[0]!;
}

/** For reports: every capitalised asset with its category and POSTED depreciation lines. */
export async function assetsForReport(q: Queryable, companyId: string) {
  const rows = await repo.assetsIn(q, companyId, ['ACTIVE', 'DISPOSED']);
  const [categories, lines] = await Promise.all([repo.listCategories(q, companyId), repo.linesOfAssets(q, rows.map((r) => r.id))]);
  const cats = new Map(categories.map((c) => [c.id, c]));
  return rows.map((r) => ({ asset: r, category: cats.get(r.categoryId)!, lines: lines.filter((l) => l.assetId === r.id && l.runStatus === 'POSTED') }));
}

/** For the balance sheet: the account ids of each category (cost and accumulated depreciation). */
export async function categoryAccounts(q: Queryable, companyId: string): Promise<{ code: string; name: string; costAccountId: string; accumAccountId: string }[]> {
  return (await repo.listCategories(q, companyId)).map((c) => ({ code: c.code, name: c.name, costAccountId: c.costAccountId, accumAccountId: c.accumAccountId }));
}

// ---------------------------------------------------------------- assets: writing

async function lockAsset(tx: Tx, companyId: string, id: string): Promise<repo.FixedAssetRow> {
  const row = await repo.findAsset(tx, companyId, id, true);
  if (!row) throw new AppError('NOT_FOUND', 'Fixed asset not found');
  return row;
}

function assertStatus(row: repo.FixedAssetRow, ...allowed: FixedAssetStatus[]): void {
  if (!allowed.includes(row.status)) {
    throw new AppError(['DISPOSED', 'CANCELLED'].includes(row.status) ? 'RECORD_LOCKED' : 'INVALID_TRANSITION', `Asset ${row.docNo} is ${row.status}`, { status: row.status });
  }
}

async function assetValues(q: Queryable, auth: AuthContext, input: FixedAssetRequest) {
  const category = await repo.findCategory(q, auth.companyId, input.categoryId);
  if (!category) throw new AppError('VALIDATION_FAILED', 'Asset category not found', { field: 'categoryId' });
  if (!category.isActive) throw new AppError('VALIDATION_FAILED', `Category ${category.code} is not active`, { field: 'categoryId' });
  if (input.vendorId) await assertPurchVendor(q, auth.companyId, input.vendorId);
  if (input.inServiceDate < input.acquisitionDate) throw new AppError('VALIDATION_FAILED', 'The asset is put in service on or after its acquisition', { field: 'inServiceDate' });
  const start = monthOf(input.depreciationStart ?? input.inServiceDate);
  if (start < monthOf(input.inServiceDate)) throw new AppError('VALIDATION_FAILED', 'Depreciation starts in or after the in-service month', { field: 'depreciationStart' });
  const residual = D(input.residualValue ?? '0');
  const opening = D(input.openingAccumulated ?? '0');
  if (residual.plus(opening).gt(input.cost)) {
    throw new AppError('VALIDATION_FAILED', 'Residual value and opening accumulated depreciation together cannot exceed the cost', { field: 'residualValue' });
  }
  return {
    name: input.name.trim(),
    categoryId: input.categoryId,
    location: input.location?.trim() || null,
    serialNo: input.serialNo?.trim() || null,
    vendorId: input.vendorId ?? null,
    acquisitionDate: input.acquisitionDate,
    inServiceDate: input.inServiceDate,
    depreciationStart: start,
    cost: m2(input.cost),
    residualValue: m2(residual),
    openingAccumulated: m2(opening),
    notes: input.notes?.trim() || null,
  };
}

export async function createAsset(auth: AuthContext, input: FixedAssetRequest): Promise<FixedAssetDto> {
  const id = await withTransaction(txContext(auth, 'register fixed asset'), async (tx) => {
    const values = await assetValues(tx, auth, input);
    const row = await repo.insertAsset(tx, { docNo: await nextDocNo(tx, ASSET_DOC_TYPE, input.acquisitionDate), status: 'DRAFT', ...values });
    await recordInitialStatus(tx, AssetMoves, { entityId: row.id, to: 'DRAFT', actor: auth });
    return row.id;
  });
  return getAsset(auth, id);
}

export async function updateAsset(auth: AuthContext, id: string, input: FixedAssetRequest): Promise<FixedAssetDto> {
  await withTransaction(txContext(auth, 'edit fixed asset'), async (tx) => {
    assertStatus(await lockAsset(tx, auth.companyId, id), 'DRAFT');
    await repo.updateAsset(tx, id, await assetValues(tx, auth, input));
  });
  return getAsset(auth, id);
}

export async function cancelAsset(auth: AuthContext, id: string, reason: string): Promise<FixedAssetDto> {
  await withTransaction(txContext(auth, `cancel fixed asset: ${reason}`), async (tx) => {
    assertStatus(await lockAsset(tx, auth.companyId, id), 'DRAFT');
    await transition(tx, AssetMoves, { entityId: id, to: 'CANCELLED', actor: auth, reason });
  });
  return getAsset(auth, id);
}

/** Capitalise: ASSET_ACQUISITION Dr cost / Cr accumulated depreciation brought in / Cr fixed asset clearing. */
export async function capitaliseAsset(auth: AuthContext, id: string, input: CapitaliseAssetRequest): Promise<FixedAssetDto> {
  await withTransaction(txContext(auth, 'capitalise fixed asset'), async (tx) => {
    const row = await lockAsset(tx, auth.companyId, id);
    assertStatus(row, 'DRAFT');
    const category = await repo.findCategory(tx, auth.companyId, row.categoryId);
    if (!category?.isActive) throw new AppError('VALIDATION_FAILED', 'The asset category is not active', { field: 'categoryId' });
    if (input.capitalisationDate > companyToday()) throw new AppError('VALIDATION_FAILED', 'The capitalisation date cannot be in the future', { field: 'capitalisationDate' });
    if (input.capitalisationDate < row.acquisitionDate) {
      throw new AppError('VALIDATION_FAILED', 'An asset is capitalised on or after its acquisition date', { field: 'capitalisationDate' });
    }
    if (row.vendorId) await assertPurchVendor(tx, auth.companyId, row.vendorId);
    const opening = D(row.openingAccumulated);
    const lines: JournalLineInput[] = [
      { role: 'FIXED_ASSET_COST', assetCategoryId: row.categoryId, debit: row.cost },
      ...(opening.isZero() ? [] : [{ role: 'ACCUMULATED_DEPRECIATION' as const, assetCategoryId: row.categoryId, credit: m2(opening) }]),
      { role: 'FIXED_ASSET_CLEARING', vendorId: row.vendorId ?? undefined, credit: m2(D(row.cost).minus(opening)) },
    ];
    const journal = await postJournal(tx, auth, {
      event: 'ASSET_ACQUISITION',
      sourceType: ASSET_SOURCE,
      sourceId: id,
      date: input.capitalisationDate,
      narration: `Fixed asset ${row.docNo} ${row.name} capitalised`.slice(0, 500),
      lines,
    });
    await transition(tx, AssetMoves, {
      entityId: id,
      to: 'ACTIVE',
      actor: auth,
      alsoSet: { capitalisation_date: input.capitalisationDate, acquisition_journal_id: journal.id },
    });
  });
  return getAsset(auth, id);
}

/** Dispose (Finance Manager, e-signature APPROVED + reason): Dr accumulated, Dr Bank, Dr loss / Cr gain, Cr cost. */
export async function disposeAsset(auth: AuthContext, id: string, input: DisposeAssetRequest, meta: RequestMeta): Promise<FixedAssetDto> {
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Disposing of an asset needs the meaning APPROVED');
  const proof = await verifySignature(auth, input.signature, meta);
  const reason = input.signature.reason;
  await withTransaction(txContext(auth, `dispose of fixed asset: ${reason}`), async (tx) => {
    const row = await lockAsset(tx, auth.companyId, id);
    assertStatus(row, 'ACTIVE');
    if (input.disposalDate > companyToday()) throw new AppError('VALIDATION_FAILED', 'The disposal date cannot be in the future', { field: 'disposalDate' });
    if (input.disposalDate < row.capitalisationDate!) throw new AppError('VALIDATION_FAILED', 'The disposal date is before the asset was capitalised', { field: 'disposalDate' });
    const lines = (await repo.linesOfAssets(tx, [id])).filter((l) => l.runStatus === 'POSTED');
    const depreciatedTo = lines.length ? lines[lines.length - 1]!.month : null;
    if (depreciatedTo && monthOf(input.disposalDate) <= depreciatedTo) {
      throw new AppError('DEPRECIATED_PAST_DISPOSAL', `Asset ${row.docNo} is depreciated to ${depreciatedTo.slice(5, 7)}-${depreciatedTo.slice(0, 4)}; dispose after that month or reverse the later runs`, {
        depreciatedTo,
      });
    }
    const accumulated = lines.reduce((s, l) => s.plus(l.amount), D(row.openingAccumulated));
    const proceeds = D(input.proceeds);
    const gain = proceeds.minus(D(row.cost).minus(accumulated));
    const journalLines: JournalLineInput[] = [
      ...(accumulated.isZero() ? [] : [{ role: 'ACCUMULATED_DEPRECIATION' as const, assetCategoryId: row.categoryId, debit: m2(accumulated) }]),
      ...(proceeds.isZero() ? [] : [{ role: 'BANK' as const, debit: m2(proceeds) }]),
      ...(gain.lt(0) ? [{ role: 'ASSET_DISPOSAL_LOSS' as const, debit: m2(gain.neg()) }] : []),
      ...(gain.gt(0) ? [{ role: 'ASSET_DISPOSAL_GAIN' as const, credit: m2(gain) }] : []),
      { role: 'FIXED_ASSET_COST', assetCategoryId: row.categoryId, credit: row.cost },
    ];
    const journal = await postJournal(tx, auth, {
      event: 'ASSET_DISPOSAL',
      sourceType: ASSET_SOURCE,
      sourceId: id,
      date: input.disposalDate,
      narration: `Fixed asset ${row.docNo} ${row.name} disposed: ${reason}`.slice(0, 500),
      lines: journalLines,
    });
    const signature = await recordSignature(tx, proof, { table: ASSET_TABLE, id }, ['APPROVED']);
    await transition(tx, AssetMoves, {
      entityId: id,
      to: 'DISPOSED',
      actor: auth,
      signature,
      reason,
      alsoSet: {
        disposal_date: input.disposalDate,
        disposal_proceeds: m2(proceeds),
        accumulated_at_disposal: m2(accumulated),
        disposal_gain: m2(gain),
        disposal_reason: reason,
        disposal_journal_id: journal.id,
        disposed_by: auth.userId,
      },
    });
  });
  return getAsset(auth, id);
}

// ---------------------------------------------------------------- depreciation runs

async function runDtos(q: Queryable, companyId: string, rows: repo.DepreciationRunRow[]): Promise<DepreciationRunDto[]> {
  const lines = await repo.linesOfRuns(q, rows.map((r) => r.id));
  const assets = new Map<string, repo.FixedAssetRow>();
  for (const id of new Set(lines.map((l) => l.assetId))) {
    const a = await repo.findAsset(q, companyId, id);
    if (a) assets.set(id, a);
  }
  const cats = new Map((await repo.listCategories(q, companyId)).map((c) => [c.id, c]));
  const names = await userNames(q, [...rows.map((r) => r.createdBy), ...rows.flatMap((r) => (r.reversedBy ? [r.reversedBy] : []))]);
  const periods = new Map(await Promise.all([...new Set(rows.map((r) => r.periodId))].map(async (pid) => [pid, (await periodById(q, companyId, pid))?.name ?? ''] as const)));
  const journals = new Map((await Promise.all([...new Set(rows.map((r) => r.periodId))].map((pid) => journalsOfSource(q, companyId, RUN_SOURCE, pid)))).flat().map((j) => [j.id, j.docNo]));
  return rows.map((r) => {
    const mine = lines.filter((l) => l.runId === r.id);
    const byCat = new Map<string, Decimal>();
    for (const l of mine) {
      const cat = assets.get(l.assetId)!.categoryId;
      byCat.set(cat, (byCat.get(cat) ?? D(0)).plus(l.amount));
    }
    return {
      id: r.id,
      periodId: r.periodId,
      periodName: periods.get(r.periodId) ?? '',
      periodMonth: r.periodMonth,
      runDate: r.runDate,
      total: r.total,
      journalId: r.journalId,
      journalDocNo: r.journalId ? (journals.get(r.journalId) ?? null) : null,
      status: r.status,
      createdByName: names.get(r.createdBy) ?? '',
      createdAt: r.createdAt.toISOString(),
      reversedByName: r.reversedBy ? (names.get(r.reversedBy) ?? '') : null,
      reversalDate: r.reversalDate,
      reversalReason: r.reversalReason,
      categories: [...byCat].map(([categoryId, amount]) => ({ categoryId, code: cats.get(categoryId)?.code ?? '', name: cats.get(categoryId)?.name ?? '', amount: m2(amount) })),
      assetCount: new Set(mine.map((l) => l.assetId)).size,
    };
  });
}

export async function listRuns(auth: AuthContext, query: DepreciationRunListQuery): Promise<Page<DepreciationRunDto>> {
  const { rows, total } = await repo.listRuns(db, auth.companyId, query, query.pageSize, (query.page - 1) * query.pageSize);
  return { items: await runDtos(db, auth.companyId, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getRun(auth: AuthContext, id: string): Promise<DepreciationRunDto> {
  const row = await repo.findRun(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Depreciation run not found');
  return (await runDtos(db, auth.companyId, [row]))[0]!;
}

/**
 * The monthly run for a fiscal period (OPEN, one calendar month). Idempotent: a POSTED run of the month is returned
 * as it is. Depreciates every ACTIVE asset up to the period's month (catching up months not yet run).
 */
export async function runDepreciation(auth: AuthContext, periodId: string): Promise<{ run: DepreciationRunDto; created: boolean }> {
  const result = await withTransaction(txContext(auth, 'depreciation run'), async (tx) => {
    const period = await periodById(tx, auth.companyId, periodId);
    if (!period) throw new AppError('VALIDATION_FAILED', 'Fiscal period not found', { field: 'periodId' });
    const month = monthOf(period.endDate);
    if (period.startDate !== month) throw new AppError('VALIDATION_FAILED', `Period ${period.name} is not one calendar month`, { field: 'periodId' });
    if (period.endDate > companyToday()) throw new AppError('VALIDATION_FAILED', `Period ${period.name} has not ended yet; run depreciation after its last day`, { field: 'periodId' });
    const existing = await repo.postedRunOfMonth(tx, auth.companyId, month);
    if (existing) return { id: existing.id, created: false };
    if (period.status !== 'OPEN') throw new AppError('PERIOD_CLOSED', `Period ${period.name} is closed`, { periodId });
    const latest = await repo.latestPostedRun(tx, auth.companyId);
    if (latest && latest.periodMonth > month) {
      throw new AppError('RUN_OUT_OF_ORDER', `Depreciation is already run for ${latest.periodMonth.slice(5, 7)}-${latest.periodMonth.slice(0, 4)}; reverse the later runs first`);
    }
    const assets = await repo.assetsIn(tx, auth.companyId, ['ACTIVE'], true);
    const cats = new Map((await repo.listCategories(tx, auth.companyId)).map((c) => [c.id, c]));
    const history = await repo.linesOfAssets(tx, assets.map((a) => a.id));
    const due: { assetId: string; categoryId: string; month: string; amount: Decimal }[] = [];
    for (const a of assets) {
      const posted = history.filter((l) => l.assetId === a.id && l.runStatus === 'POSTED');
      const accumulated = posted.reduce((s, l) => s.plus(l.amount), D(a.openingAccumulated));
      const from = posted.length ? nextMonth(posted[posted.length - 1]!.month) : a.depreciationStart;
      const c = cats.get(a.categoryId)!;
      for (const s of schedule({ method: c.method, ratePct: c.ratePct, cost: a.cost, residualValue: a.residualValue }, accumulated, from, month)) {
        due.push({ assetId: a.id, categoryId: a.categoryId, month: s.month, amount: s.amount });
      }
    }
    const total = due.reduce((s, d) => s.plus(d.amount), D(0));
    let journalId: string | null = null;
    if (!total.isZero()) {
      const byCat = new Map<string, Decimal>();
      for (const d of due) byCat.set(d.categoryId, (byCat.get(d.categoryId) ?? D(0)).plus(d.amount));
      const lines: JournalLineInput[] = [...byCat].flatMap(([categoryId, amount]) => [
        { role: 'DEPRECIATION_EXPENSE' as const, assetCategoryId: categoryId, debit: m2(amount), narration: `Depreciation ${cats.get(categoryId)!.code}` },
        { role: 'ACCUMULATED_DEPRECIATION' as const, assetCategoryId: categoryId, credit: m2(amount), narration: `Depreciation ${cats.get(categoryId)!.code}` },
      ]);
      const journal = await postJournal(tx, auth, {
        event: 'DEPRECIATION',
        sourceType: RUN_SOURCE,
        sourceId: periodId,
        date: period.endDate,
        narration: `Depreciation for ${period.name}`,
        lines,
      });
      journalId = journal.id;
    }
    // The journal names the period (its source), so it is posted first; the run names its journal.
    const run = await repo.insertRun(tx, { periodId, periodMonth: month, runDate: period.endDate, total: m2(total), journalId, status: 'POSTED' });
    await recordInitialStatus(tx, RunMoves, { entityId: run.id, to: 'POSTED', actor: auth });
    await repo.insertLines(tx, due.map((d) => ({ runId: run.id, assetId: d.assetId, month: d.month, amount: m2(d.amount) })));
    return { id: run.id, created: true };
  });
  return { run: await getRun(auth, result.id), created: result.created };
}

/** A Finance Manager reverses the latest run (e-signature REVERSED + reason); its journal is mirrored today. */
export async function reverseRun(auth: AuthContext, id: string, input: ReverseDepreciationRunRequest, meta: RequestMeta): Promise<DepreciationRunDto> {
  if (input.signature.meaning !== 'REVERSED') throw new AppError('VALIDATION_FAILED', 'Reversing a depreciation run needs the meaning REVERSED');
  const proof = await verifySignature(auth, input.signature, meta);
  const reason = input.signature.reason;
  await withTransaction(txContext(auth, `reverse depreciation run: ${reason}`), async (tx) => {
    const run = await repo.findRun(tx, auth.companyId, id, true);
    if (!run) throw new AppError('NOT_FOUND', 'Depreciation run not found');
    if (run.status !== 'POSTED') throw new AppError('RECORD_LOCKED', 'This depreciation run is already reversed');
    const latest = await repo.latestPostedRun(tx, auth.companyId);
    if (latest && latest.id !== id) throw new AppError('RUN_OUT_OF_ORDER', 'Reverse the later depreciation runs first');
    const lines = await repo.linesOfRuns(tx, [id]);
    for (const assetId of new Set(lines.map((l) => l.assetId))) {
      const a = await repo.findAsset(tx, auth.companyId, assetId);
      if (a?.status === 'DISPOSED') throw new AppError('IN_USE', `Asset ${a.docNo} of this run has been disposed since`);
    }
    const date = companyToday();
    if (run.journalId) await reverseJournal(tx, auth, { entryId: run.journalId, date, reason: `Depreciation run reversed: ${reason}` });
    const signature = await recordSignature(tx, proof, { table: RUN_TABLE, id }, ['REVERSED']);
    await transition(tx, RunMoves, {
      entityId: id,
      to: 'REVERSED',
      actor: auth,
      signature,
      reason,
      alsoSet: { reversed_by: auth.userId, reversed_at: new Date().toISOString(), reversal_date: date, reversal_reason: reason },
    });
  });
  return getRun(auth, id);
}
