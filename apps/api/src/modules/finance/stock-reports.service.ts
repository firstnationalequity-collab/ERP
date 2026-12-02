import type { FinanceReportQuery, FinanceReportResult } from '@albert/shared';
import { db, type Queryable } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { inventoryValue, stockLedger, stockValuation, productionMaterialCosts } from '../../engines/inventory';
import { batchCosts } from '../production/batch-costs.service';
import { ReportDecimal, amount, col, detail, limitRows, reportDates, subtotal } from './reports.service';
import { inventoryGlBalance } from './reports.repo';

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
    ],
  };
}

async function batchReport(q: Queryable, auth: AuthContext, from: string, to: string, batchId?: string): Promise<FinanceReportResult> {
  const rows = limitRows(await batchCosts(q, auth, from, to, batchId));
  const materials = await productionMaterialCosts(q, auth.companyId, rows.map((b) => b.id), to);
  return {
    columns: [col('batchNo', 'Batch no.'), col('product', 'Product'), col('source', 'Production order'), col('status', 'Cost status'),
      col('closedOn', 'Close date', 'date'), col('ownership', 'Ownership'),
      col('issued', 'Materials issued', 'money'), col('returned', 'Material returns', 'money'),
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
          issued: amount(materialsForBatch?.issued ?? 0), returned: amount(materialsForBatch?.returned ?? 0),
          conversion: b.conversion ?? '', adjustment: b.adjustment ?? '', variance: b.variance ?? '',
          cost: b.cost ?? '', outputQty: outputQty ?? '', yieldPct: outputQty ? b.yieldPct ?? '' : '',
          unitCost: b.cost !== null && outputQty ? new ReportDecimal(b.cost).div(outputQty).toFixed(6) : '' },
      };
    }),
  };
}
