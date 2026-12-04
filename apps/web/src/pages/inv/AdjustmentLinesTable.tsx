// Lines of a stock adjustment: on the adjustments page and in the approvals inbox.
import { Table } from 'antd';
import type { StockAdjustmentLineDto } from '@albert/shared';
import { formatDecimal, formatPKR } from '../../lib/format';

export function AdjustmentLinesTable({ lines }: { lines: StockAdjustmentLineDto[] }) {
  return (
    <Table<StockAdjustmentLineDto>
      rowKey="id"
      size="small"
      pagination={false}
      dataSource={lines}
      columns={[
        { title: '#', dataIndex: 'lineNo', width: 48 },
        { title: 'Item', render: (_, l) => `${l.itemCode} — ${l.itemName}` },
        { title: 'Lot', render: (_, l) => `${l.lotNo}${l.customerOwned ? ' (customer-owned)' : ''}` },
        { title: 'Location', dataIndex: 'locationCode' },
        { title: 'In / out', dataIndex: 'direction' },
        { title: 'Quantity', align: 'right', render: (_, l) => `${formatDecimal(l.qty, 4)} ${l.uomCode}` },
        { title: 'Value', align: 'right', render: (_, l) => (l.value === null ? '' : formatPKR(l.value)) },
      ]}
    />
  );
}
