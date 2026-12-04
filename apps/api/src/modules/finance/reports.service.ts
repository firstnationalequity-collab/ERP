import { Decimal } from 'decimal.js';
import { fiscalYearOf, type FinanceReport, type FinanceReportQuery, type FinanceReportResult, type ReportColumn, type ReportRow } from '@albert/shared';
import { db } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import * as repo from './reports.repo';
import { categoryAccounts } from './assets.service';

type LedgerReport = Extract<FinanceReport, 'trial-balance' | 'profit-loss' | 'balance-sheet' | 'general-ledger'>;
export const col = (key: string, title: string, format?: ReportColumn['format']): ReportColumn => ({ key, title, format });
export const ReportDecimal = Decimal.clone({ precision: 40 });
export const amount = (value: Decimal.Value): string => new ReportDecimal(value).toFixed(2);
const sum = (values: Decimal.Value[]) => values.reduce<Decimal>((acc, value) => acc.plus(value), new ReportDecimal(0));
export const detail = (key: string, cells: ReportRow['cells']): ReportRow => ({ key, cells });
export const subtotal = (key: string, cells: ReportRow['cells']): ReportRow => ({ key, cells, summary: true });
const accountColumns = [col('code', 'Account'), col('name', 'Name')];
const closing = (a: repo.AccountBalance) => new ReportDecimal(a.opening).plus(a.debit).minus(a.credit);

export function reportDates(query: FinanceReportQuery) {
  const to = query.to ?? companyToday();
  const from = query.from ?? `${to.slice(0, 7)}-01`;
  if (from > to || (query.compareFrom && query.compareTo && query.compareFrom > query.compareTo)) {
    throw new AppError('VALIDATION_FAILED', 'The start date is after the end date');
  }
  return { from, to, ytdFrom: fiscalYearOf(to).startDate };
}

export function limitRows<T>(rows: T[]): T[] {
  if (rows.length > 20_000) throw new AppError('VALIDATION_FAILED', 'Narrow the filters to at most 20,000 report rows');
  return rows;
}

export async function financialReport(auth: AuthContext, report: LedgerReport, query: FinanceReportQuery): Promise<FinanceReportResult> {
  const { from, to, ytdFrom } = reportDates(query);
  if (report === 'general-ledger') {
    if (!query.accountId) throw new AppError('VALIDATION_FAILED', 'Select an account');
    const lines = limitRows(await repo.ledger(db, auth.companyId, query.accountId, from, to, query.costCenterId));
    return {
      columns: [col('date', 'Date', 'date'), col('docNo', 'Journal no.'), col('source', 'Source document'),
        col('narration', 'Description'), col('debit', 'Debit', 'money'), col('credit', 'Credit', 'money'),
        col('balance', 'Running balance', 'money')],
      rows: lines.map((line) => ({
        key: line.id, source: { type: line.sourceType, id: line.sourceId, journalId: line.journalId },
        cells: { date: line.date, docNo: line.docNo, narration: line.narration, debit: line.debit,
          credit: line.credit, balance: line.balance, source: line.sourceId ? `${line.sourceType} #${line.sourceId}` : line.docNo },
      })),
    };
  }
  const compareTo = report === 'trial-balance' ? null : query.compareTo ?? null;
  const compareFrom = compareTo
    ? (report === 'balance-sheet' ? '0001-01-01' : query.compareFrom ?? `${compareTo.slice(0, 7)}-01`)
    : null;
  if (compareFrom && compareTo && compareFrom > compareTo) throw new AppError('VALIDATION_FAILED', 'Comparison dates are out of order');
  if (report === 'balance-sheet') {
    return db.transaction(async (tx) => {
      const balances = (date: string) => repo.accountBalances(tx, auth.companyId, {
        from: date, to: date, ytdFrom: fiscalYearOf(date).startDate, compareFrom: null, compareTo: null,
      });
      const current = await balances(to);
      const comparison = compareTo ? await balances(compareTo) : null;
      return balanceSheet(current, comparison, to, compareTo, await categoryAccounts(tx, auth.companyId));
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
  const accounts = await repo.accountBalances(db, auth.companyId, { from, to, ytdFrom, compareFrom, compareTo },
    report === 'profit-loss' ? query.costCenterId : undefined);
  return report === 'trial-balance' ? trialBalance(accounts) : profitLoss(accounts, compareTo !== null);
}

function trialBalance(accounts: repo.AccountBalance[]): FinanceReportResult {
  return {
    columns: [...accountColumns, col('opening', 'Opening balance', 'money'), col('debit', 'Period debit', 'money'),
      col('credit', 'Period credit', 'money'), col('closing', 'Closing balance', 'money')],
    rows: [...accounts.map((a) => detail(a.id, { code: a.code, name: a.name, opening: amount(a.opening),
      debit: amount(a.debit), credit: amount(a.credit), closing: amount(closing(a)) })),
      subtotal('total', { name: 'Total', opening: amount(sum(accounts.map((a) => a.opening))),
        debit: amount(sum(accounts.map((a) => a.debit))), credit: amount(sum(accounts.map((a) => a.credit))),
        closing: amount(sum(accounts.map(closing))) })],
  };
}

const profitAccounts = (accounts: repo.AccountBalance[]) => accounts.filter((a) => a.type === 'INCOME' || a.type === 'EXPENSE');

function profitLoss(accounts: repo.AccountBalance[], compared: boolean): FinanceReportResult {
  const groups = new Map<string, repo.AccountBalance[]>();
  for (const a of profitAccounts(accounts)) {
    const key = `${a.type}:${a.groupCode}`;
    const group = groups.get(key) ?? [];
    group.push(a);
    groups.set(key, group);
  }
  function totals(accounts: repo.AccountBalance[], creditNormal: boolean) {
    const side = creditNormal ? -1 : 1;
    return {
      period: amount(sum(accounts.map((a) => new ReportDecimal(a.debit).minus(a.credit))).mul(side)),
      ytd: amount(sum(accounts.map((a) => a.ytd)).mul(side)),
      ...(compared ? { comparison: amount(sum(accounts.map((a) => a.other)).mul(side)) } : {}),
    };
  }
  return {
    columns: [col('type', 'Type'), ...accountColumns, col('period', 'Period', 'money'), col('ytd', 'Year to date', 'money'),
      ...(compared ? [col('comparison', 'Comparison period', 'money')] : [])],
    rows: [...[...groups].map(([key, group]) => {
      const first = group[0]!;
      return detail(key, { type: first.type === 'INCOME' ? 'Income' : 'Expense', code: first.groupCode,
        name: first.groupName, ...totals(group, first.type === 'INCOME') });
    }), subtotal('profit', { name: 'Net profit / (loss)', ...totals(profitAccounts(accounts), true) })],
  };
}

type AssetCategoryAccounts = Awaited<ReturnType<typeof categoryAccounts>>;

function balanceSheet(
  current: repo.AccountBalance[],
  prior: repo.AccountBalance[] | null,
  to: string,
  priorDate: string | null,
  assetCategories: AssetCategoryAccounts = [],
): FinanceReportResult {
  function sheet(rows: repo.AccountBalance[]) {
    const profit = profitAccounts(rows);
    const ytd = sum(profit.map((a) => a.ytd)).neg();
    const retained = sum(profit.map(closing)).neg().minus(ytd);
    const sections = ['ASSET', 'LIABILITY', 'EQUITY'] as const;
    const totals = sections.map((type) => sum(rows.filter((a) => a.type === type).map((a) => closing(a).mul(type === 'ASSET' ? 1 : -1))));
    const [assets, liabilities, equity] = [totals[0]!, totals[1]!, totals[2]!.plus(ytd).plus(retained)];
    return { ytd, retained, assets, liabilities, equity,
      rightSide: liabilities.plus(equity), difference: assets.minus(liabilities).minus(equity) };
  }
  const now = sheet(current);
  const prev = prior ? sheet(prior) : null;
  const previousAccounts = new Map(prior?.map((a) => [a.id, a]));
  const all = new Map([...(prior ?? []), ...current].map((a) => [a.id, a]));
  const activeAccounts = new Set(current.map((a) => a.id));
  const rows: ReportRow[] = [];
  const balances = (value: Decimal.Value, comparison?: Decimal.Value) => ({
    balance: amount(value), ...(prev ? { comparison: amount(comparison ?? 0) } : {}),
  });
  const addSubtotal = (id: keyof typeof now, name: string) => rows.push(subtotal(id, { name, ...balances(now[id], prev?.[id]) }));
  for (const [type, name] of [['ASSET', 'Assets'], ['LIABILITY', 'Liabilities'], ['EQUITY', 'Equity']] as const) {
    for (const a of [...all.values()].filter((a) => a.type === type).sort((a, b) => a.code.localeCompare(b.code))) {
      const p = previousAccounts.get(a.id);
      const side = type === 'ASSET' ? 1 : -1;
      rows.push(detail(a.id, { type: name, code: a.code, name: a.name,
        ...balances(activeAccounts.has(a.id) ? closing(a).mul(side) : 0, p ? closing(p).mul(side) : undefined) }));
    }
    if (type === 'EQUITY') {
      rows.push(detail('retained', { type: name, name: 'Prior-year profit carried forward', ...balances(now.retained, prev?.retained) }));
      rows.push(detail('ytd', { type: name, name: 'Current-year profit', ...balances(now.ytd, prev?.ytd) }));
    }
    const key = type === 'ASSET' ? 'assets' : type === 'LIABILITY' ? 'liabilities' : 'equity';
    addSubtotal(key, `Total ${name.toLowerCase()}`);
  }
  addSubtotal('rightSide', 'Total liabilities and equity');
  addSubtotal('difference', 'Balance sheet difference');
  // FIN-06 (0091): fixed assets by category: each category's own cost and accumulated depreciation accounts, already
  // in the assets above; shown again as net book value per category (not added to any total).
  const balanceOf = (rows: repo.AccountBalance[] | null, id: string) => {
    const a = rows?.find((x) => x.id === id);
    return a ? closing(a) : new ReportDecimal(0);
  };
  for (const c of assetCategories) {
    const net = (rows: repo.AccountBalance[] | null) => balanceOf(rows, c.costAccountId).plus(balanceOf(rows, c.accumAccountId));
    const cost = balanceOf(current, c.costAccountId);
    if (cost.isZero() && net(current).isZero() && (!prior || net(prior).isZero())) continue;
    rows.push(detail(`fixed-assets-${c.code}`, {
      type: 'Fixed assets by category (included in assets)', code: c.code,
      name: `${c.name}: cost ${amount(cost)} less accumulated depreciation ${amount(balanceOf(current, c.accumAccountId).neg())}`,
      ...balances(net(current), prior ? net(prior) : undefined),
    }));
  }
  return {
    columns: [col('type', 'Section'), ...accountColumns, col('balance', `As of ${to}`, 'money'),
      ...(priorDate ? [col('comparison', `As of ${priorDate}`, 'money')] : [])],
    rows,
  };
}
