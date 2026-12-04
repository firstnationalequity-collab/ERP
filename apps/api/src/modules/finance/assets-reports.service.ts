// Fixed asset reports (owner 2026-12-04, FIN-06; 0091), in the Finance → Reports framework (Excel export there):
//   fixed-asset-register   as of a date: every asset capitalised by then, cost, accumulated depreciation and net book
//                          value from the depreciation runs posted by then, per category and in total.
//   depreciation-schedule  for a range of months: each asset's depreciation per month, POSTED from the runs, and
//                          PROJECTED (same arithmetic as the run) for months not yet run.
import { Decimal } from 'decimal.js';
import type { FinanceReportQuery, FinanceReportResult, ReportRow } from '@albert/shared';
import { db } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { assetsForReport, monthOf, monthsBetween, nextMonth, schedule } from './assets.service';
import { amount, col, detail, limitRows, subtotal } from './reports.service';

export type AssetReport = 'fixed-asset-register' | 'depreciation-schedule';
const D = (v: Decimal.Value) => new Decimal(v);

export async function assetReport(auth: AuthContext, report: AssetReport, query: FinanceReportQuery): Promise<FinanceReportResult> {
  const to = query.to ?? companyToday();
  const data = await assetsForReport(db, auth.companyId);
  if (report === 'fixed-asset-register') {
    const rows: ReportRow[] = [];
    const totals = new Map<string, { name: string; cost: Decimal; acc: Decimal }>();
    const sorted = data
      .filter((d) => d.asset.capitalisationDate! <= to)
      .sort((a, b) => a.category.code.localeCompare(b.category.code) || a.asset.docNo.localeCompare(b.asset.docNo));
    for (const { asset, category, lines } of sorted) {
      const disposed = asset.status === 'DISPOSED' && asset.disposalDate! <= to;
      const acc = lines.filter((l) => l.runDate <= to).reduce((s, l) => s.plus(l.amount), D(asset.openingAccumulated));
      const t = totals.get(category.code) ?? { name: category.name, cost: D(0), acc: D(0) };
      if (!disposed) {
        t.cost = t.cost.plus(asset.cost);
        t.acc = t.acc.plus(acc);
      }
      totals.set(category.code, t);
      rows.push(detail(asset.id, {
        category: category.code, docNo: asset.docNo, name: asset.name, location: asset.location ?? '',
        acquisitionDate: asset.acquisitionDate, method: `${category.method === 'STRAIGHT_LINE' ? 'Straight line' : 'Reducing balance'} ${D(category.ratePct).toString()} %`,
        cost: amount(disposed ? 0 : asset.cost), accumulated: amount(disposed ? 0 : acc), nbv: amount(disposed ? 0 : D(asset.cost).minus(acc)),
        status: disposed ? `Disposed ${asset.disposalDate!.split('-').reverse().join('-')}` : 'In use',
      }));
    }
    const all = { cost: D(0), acc: D(0) };
    for (const [code, t] of totals) {
      rows.push(subtotal(`cat-${code}`, { category: code, name: `Total ${t.name}`, cost: amount(t.cost), accumulated: amount(t.acc), nbv: amount(t.cost.minus(t.acc)) }));
      all.cost = all.cost.plus(t.cost);
      all.acc = all.acc.plus(t.acc);
    }
    rows.push(subtotal('total', { name: 'Total fixed assets', cost: amount(all.cost), accumulated: amount(all.acc), nbv: amount(all.cost.minus(all.acc)) }));
    return {
      columns: [col('category', 'Category'), col('docNo', 'Asset no.'), col('name', 'Asset'), col('location', 'Location'),
        col('acquisitionDate', 'Acquired', 'date'), col('method', 'Method'), col('cost', 'Cost', 'money'),
        col('accumulated', 'Accumulated depreciation', 'money'), col('nbv', 'Net book value', 'money'), col('status', 'Status')],
      rows: limitRows(rows),
    };
  }
  const from = monthOf(query.from ?? to);
  const months = monthsBetween(from, monthOf(to));
  if (months.length === 0) throw new AppError('VALIDATION_FAILED', 'The start date is after the end date');
  if (months.length > 36) throw new AppError('VALIDATION_FAILED', 'A depreciation schedule covers at most 36 months');
  const rows: ReportRow[] = [];
  let posted = D(0);
  let projected = D(0);
  for (const { asset, category, lines } of data.sort((a, b) => a.category.code.localeCompare(b.category.code) || a.asset.docNo.localeCompare(b.asset.docNo))) {
    const byMonth = new Map(lines.map((l) => [l.month, l.amount]));
    const last = lines.length ? lines[lines.length - 1]!.month : null;
    const accumulated = lines.reduce((s, l) => s.plus(l.amount), D(asset.openingAccumulated));
    // Projection: ACTIVE assets only, from the month after the last month run (or the depreciation start).
    const future = asset.status === 'ACTIVE'
      ? new Map(schedule({ method: category.method, ratePct: category.ratePct, cost: asset.cost, residualValue: asset.residualValue },
          accumulated, last ? nextMonth(last) : asset.depreciationStart, monthOf(to)).map((s) => [s.month, s.amount]))
      : new Map<string, Decimal>();
    let acc = D(asset.openingAccumulated).plus(lines.filter((l) => l.month < from).reduce((s, l) => s.plus(l.amount), D(0)));
    acc = acc.plus([...future].filter(([m]) => m < from).reduce((s, [, a]) => s.plus(a), D(0)));
    for (const month of months) {
      const p = byMonth.get(month);
      const f = future.get(month);
      if (!p && !f) continue;
      const value = D(p ?? f!);
      acc = acc.plus(value);
      if (p) posted = posted.plus(value);
      else projected = projected.plus(value);
      rows.push(detail(`${asset.id}-${month}`, {
        month: month.slice(0, 7).split('-').reverse().join('-'), category: category.code, docNo: asset.docNo, name: asset.name,
        amount: amount(value), basis: p ? 'Posted' : 'Projected', accumulated: amount(acc), nbv: amount(D(asset.cost).minus(acc)),
      }));
    }
  }
  rows.push(subtotal('posted', { name: 'Total posted', amount: amount(posted) }));
  rows.push(subtotal('projected', { name: 'Total projected', amount: amount(projected) }));
  return {
    columns: [col('month', 'Month'), col('category', 'Category'), col('docNo', 'Asset no.'), col('name', 'Asset'),
      col('amount', 'Depreciation', 'money'), col('basis', 'Posted / projected'), col('accumulated', 'Accumulated after', 'money'),
      col('nbv', 'Net book value after', 'money')],
    rows: limitRows(rows),
  };
}
