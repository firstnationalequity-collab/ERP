// Batch close (M6 task 6; 0059): the Production Supervisor submits the close (prod.batch.close), which opens the
// BATCH_CLOSE approval; the Production Manager approves it in My approvals with e-signature. The approval costs the
// batch (materials + machine + labour + overhead at the line rates in force that day), posts the journals and moves the
// batch to AWAITING_QA. Own batch: the cost goes onto the FG lot (or to production variance if the lot is empty); toll
// batch: ALBERT material + conversion go to cost of toll manufacturing, the customer's lot stays at zero.
import { Alert, App, Button, Descriptions, Space, Table, Typography } from 'antd';
import { FinancialImpact } from '../../components/FinancialImpact';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { BatchCloseCostDto, BatchCloseDto, BatchCloseResourceDto, ProductionOrderDto } from '@albert/shared';
import { api, newIdempotencyKey } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { formatDate, formatDateTime, formatDecimal } from '../../lib/format';

/** Zero test on a decimal string (no floats, rule 10). */
const isZero = (v: string) => !/[1-9]/.test(v);

function CostView({ cost }: { cost: BatchCloseCostDto }) {
  const pkr = (v: string) => formatDecimal(v, 2);
  return (
    <>
      <Descriptions size="small" column={2} bordered>
        <Descriptions.Item label={cost.isToll ? 'ALBERT-supplied materials' : 'Materials (net of returns)'}>{pkr(cost.materialsCost)}</Descriptions.Item>
        <Descriptions.Item label="Machine">{pkr(cost.machineCost)}</Descriptions.Item>
        <Descriptions.Item label="Labour">{pkr(cost.labourCost)}</Descriptions.Item>
        <Descriptions.Item label="Overhead">{pkr(cost.overheadCost)}</Descriptions.Item>
        <Descriptions.Item label="Conversion">{pkr(cost.conversionCost)}</Descriptions.Item>
        <Descriptions.Item label="Batch cost">{pkr(cost.batchCost)}</Descriptions.Item>
        {cost.isToll ? (
          <Descriptions.Item label="To cost of toll manufacturing" span={2}>{pkr(cost.tollCost)} (the customer&apos;s FG lot stays at zero value)</Descriptions.Item>
        ) : (
          <>
            <Descriptions.Item label="Booked at output">{pkr(cost.outputValue)}</Descriptions.Item>
            <Descriptions.Item label={isZero(cost.varianceValue) ? 'Added to the FG lot' : 'To production variance (FG lot empty)'}>
              {pkr(isZero(cost.varianceValue) ? cost.fgAdjustment : cost.varianceValue)}
            </Descriptions.Item>
          </>
        )}
      </Descriptions>
      <Table<BatchCloseResourceDto>
        size="small"
        rowKey="batchStageId"
        pagination={false}
        dataSource={cost.resources}
        columns={[
          { title: 'Stage', render: (_, r) => `${r.stageNo}. ${r.stageName}` },
          { title: 'Line', dataIndex: 'lineCode' },
          { title: 'Machine h', render: (_, r) => formatDecimal(r.machineHours) },
          { title: 'Labour h', render: (_, r) => formatDecimal(r.labourHours) },
          { title: 'Rates (machine / labour / OH %)', render: (_, r) => (r.machineRate ? `${formatDecimal(r.machineRate, 2)} / ${formatDecimal(r.labourRate!, 2)} / ${formatDecimal(r.overheadPct!, 2)}` : 'no rate') },
          { title: 'Machine + labour + overhead', render: (_, r) => (r.machineCost ? `${formatDecimal(r.machineCost, 2)} + ${formatDecimal(r.labourCost!, 2)} + ${formatDecimal(r.overheadCost!, 2)}` : '—') },
        ]}
      />
    </>
  );
}

export function ClosePanel({ order, onChanged }: { order: ProductionOrderDto; onChanged: () => void }) {
  const { can } = useAuth();
  const { message, modal } = App.useApp();
  const qc = useQueryClient();
  const key = ['prod', 'orders', order.id, 'close'];
  const data = useQuery({ queryKey: key, queryFn: () => api<BatchCloseDto>(`/prod/orders/${order.id}/close`) });
  const d = data.data;
  const canSubmit = can('prod.batch.close') && d !== undefined && d.status === 'IN_PROCESS' && d.blockers.length === 0;

  const submit = () =>
    modal.confirm({
      title: `Submit the close of batch ${order.batchNo}?`,
      content: 'The Production Manager approves it with e-signature; that costs the batch, posts the journals and sends it to QA.',
      onOk: async () => {
        await api(`/prod/orders/${order.id}/close`, { method: 'POST', body: {}, idempotencyKey: newIdempotencyKey() });
        void message.success('Close submitted for approval');
        await qc.invalidateQueries({ queryKey: key });
        onChanged();
      },
    });

  return (
    <Space direction="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>Batch close</Typography.Title>
      {d?.approvalId && (
        <Typography.Text type="secondary">
          Close approval: {d.approvalStatus} — <Link to="/approvals">My approvals</Link>
        </Typography.Text>
      )}
      {d && d.blockers.length > 0 && !d.closed && <Alert type="info" showIcon message="The batch cannot be closed yet" description={d.blockers.join('; ')} />}
      {d?.closed && (
        <>
          <Typography.Text>
            Closed {formatDate(d.closed.closeDate)} by {d.closed.closedByName ?? d.closed.closedBy} ({formatDateTime(d.closed.closedAt)})
          </Typography.Text>
          <CostView cost={d.closed} />
          <FinancialImpact sourceType="PROD_ORDER" sourceId={order.id}
            events={['CONVERSION_ABSORB', 'FG_COST_ADJUSTMENT', 'PRODUCTION_VARIANCE', 'TOLL_BATCH_COST']} />
        </>
      )}
      {d?.preview && (
        <>
          <Typography.Text type="secondary">What the close books at today&apos;s rates:</Typography.Text>
          <CostView cost={d.preview} />
        </>
      )}
      {canSubmit && (
        <Button type="primary" onClick={submit}>
          Submit close for approval
        </Button>
      )}
    </Space>
  );
}
