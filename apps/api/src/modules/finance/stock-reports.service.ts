import type { FinanceReportQuery, FinanceReportResult } from '@albert/shared';
import { db, type Queryable } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { inventoryValue, ownStockValueByCategory, stockLedger, stockValuation, productionMaterialCosts } from '../../engines/inventory';
import { batchCosts } from '../production/batch-costs.service';
import { extraIssuedValues } from '../production/extra-issues.service';
import { ReportDecimal, amount, col, detail, limitRows, reportDates, subtotal } from './reports.service';
import { inventoryAccountOfCategories, inventoryGlBalance, inventoryGlByAccount } from './reports.repo';

const itemColumns = [col('itemCode', 'Item code'), col('item', 'Item'), col('lot', 'Lot')];
type StockReport = 'inventory-valuation' | 'stock-ledger' | 'batch-cost';

export async function stockReport(auth: AuthContext, report: StockReport, filters: FinanceReportQuery): Promise<FinanceReportResult> {
  const { from, to } = reportDates(filters);
  if (report === 'stock-ledger') {
    if (!filters.itemId && !filters.lotId) throw new AppError('VALIDATION_FAILED', 'Select an item or lot');
    const moves = limitRows(await stockLedger(db, auth.companyId, from, to, filters));
    return {
      columns: [col('date', 'Date', 'date'), ...itemColumns, col('type', 'Movement'), col('location', 'Location'),
        col('source', 'Source document'), col('reason', 'Reason'), col('quantity', 'Quantity', 'quantity'), col('value', 'Value', 'money'),
        col('runningQty', 'Running lot quantity', 'quantity'), col('runningValue', 'Running lot value', 'money')],
      rows: moves.map((m) => ({
        key: m.id, source: { type: m.sourceType, id: m.sourceId },
        cells: {
          date: m.date, lot: m.lot, item: m.item, itemCode: m.itemCode, location: m.location,
          type: m.reversalOf ? `${m.type} (reversal)` : m.type,
          source: `${m.sourceType} #${m.sourceId}`, reason: m.reason ?? '',
          quantity: m.quantity, value: m.value, runningQty: m.runningQty, runningValue: m.runningValue,
        },
      })),
    };
  }
  return db.transaction((tx) => report === 'inventory-valuation'
    ? valuation(tx, auth.companyId, to, filters)
    : batchReport(tx, auth, from, to, filters.batchId),
  { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

async function valuation(q: Queryable, companyId: string, to: string, filters: FinanceReportQuery): Promise<FinanceReportResult> {
  const values = limitRows(await stockValuation(q, companyId, to, filters));
  const total = new ReportDecimal(await inventoryValue(q, companyId, to));
  const gl = new ReportDecimal(await inventoryGlBalance(q, companyId, to));
  const visible = values.reduce((acc, row) => acc.plus(row.value), new ReportDecimal(0));
  const accounts = await accountReconciliation(q, companyId, to);
  return {
    columns: [...itemColumns, col('location', 'Location'), col('owner', 'Ownership'),
      col('quantity', 'Quantity', 'quantity'), col('value', 'Value (PKR)', 'money')],
    rows: [
      ...values.map((v) => detail(`${v.id}:${v.locationId ?? 'lot'}`, { ...v, locationId: v.locationId ?? '' })),
      ...(filters.itemId || filters.lotId || filters.locationId
        ? [subtotal('filtered', { item: 'Filtered valuation total', value: amount(visible) })] : []),
      subtotal('stock', { item: 'Company stock ledger total', value: amount(total) }),
      subtotal('gl', { item: 'Company inventory GL total', value: amount(gl) }),
      subtotal('difference', { item: 'Difference (stock less GL)', value: amount(total.minus(gl)) }),
      ...accounts.flatMap((a) => [
        subtotal(`account:${a.accountId}:stock`, { item: `${a.code} ${a.name}: stock ledger`, value: amount(a.stock) }),
        subtotal(`account:${a.accountId}:gl`, { item: `${a.code} ${a.name}: GL`, value: amount(a.gl) }),
        subtotal(`account:${a.accountId}:difference`, { item: `${a.code} ${a.name}: difference`, value: amount(a.stock.minus(a.gl)) }),
      ]),
    ],
  };
}

/** Own-stock value per inventory account (by item category mapping) against that account's GL balance. */
async function accountReconciliation(q: Queryable, companyId: string, to: string) {
  const byCategory = await ownStockValueByCategory(q, companyId, to);
  const accountOf = await inventoryAccountOfCategories(q, companyId, byCategory.map((row) => row.categoryId), to);
  const rows = new Map((await inventoryGlByAccount(q, companyId, to)).map((a) => [a.accountId, {
    accountId: a.accountId, code: a.code, name: a.name, gl: new ReportDecimal(a.balance), stock: new ReportDecimal(0),
  }]));
  for (const { categoryId, value } of byCategory) {
    const accountId = accountOf.get(categoryId) ?? 'unmapped';
    const row = rows.get(accountId) ?? { accountId, code: '-', name: 'No inventory account mapped', gl: new ReportDecimal(0), stock: new ReportDecimal(0) };
    row.stock = row.stock.plus(value);
    rows.set(accountId, row);
  }
  return [...rows.values()].sort((a, b) => a.code.localeCompare(b.code));
}

async function batchReport(q: Queryable, auth: AuthContext, from: string, to: string, batchId?: string): Promise<FinanceReportResult> {
  const rows = limitRows(await batchCosts(q, auth, from, to, batchId));
  const materials = await productionMaterialCosts(q, auth.companyId, rows.map((b) => b.id), to);
  const extras = await extraIssuedValues(q, auth.companyId, rows.map((b) => b.id), to);
  return {
    columns: [col('batchNo', 'Batch no.'), col('product', 'Product'), col('source', 'Production order'), col('status', 'Cost status'),
      col('closedOn', 'Close date', 'date'), col('ownership', 'Ownership'),
      col('issued', 'Materials issued', 'money'), col('extraIssued', 'of which extra issues', 'money'), col('returned', 'Material returns', 'money'),
      col('conversion', 'Conversion cost', 'money'), col('adjustment', 'FG value adjustment', 'money'),
      col('variance', 'Production variance', 'money'), col('cost', 'Final batch cost', 'money'),
      col('outputQty', 'Output quantity', 'quantity'), col('unitCost', 'Final cost per unit (PKR)'), col('yieldPct', 'Yield (%)', 'quantity')],
    rows: rows.map((b) => {
      const materialsForBatch = materials.get(b.id);
      const outputQty = materialsForBatch?.hasOutput ? b.outputQty : null;
      return {
        key: b.id, source: { type: 'PROD_ORDER', id: b.id },
        cells: { batchNo: b.batchNo, product: b.product, source: b.batchNo, status: b.closedOn ? 'Closed' : 'Open',
          closedOn: b.closedOn ?? '', ownership: b.toll ? 'Toll' : 'Albert',
          issued: amount(materialsForBatch?.issued ?? 0), extraIssued: amount(extras.get(b.id) ?? 0), returned: amount(materialsForBatch?.returned ?? 0),
          conversion: b.conversion ?? '', adjustment: b.adjustment ?? '', variance: b.variance ?? '',
          cost: b.cost ?? '', outputQty: outputQty ?? '', yieldPct: outputQty ? b.yieldPct ?? '' : '',
          unitCost: b.cost !== null && outputQty ? new ReportDecimal(b.cost).div(outputQty).toFixed(6) : '' },
      };
    }),
  };
}
