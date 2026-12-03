import { useState, type ReactNode } from 'react';
import { Alert, App, Button, Card, Descriptions, Empty, Input, Space, Tabs, Tree, Typography, type TreeDataNode } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { DocumentLinks, TraceTarget, type LookupKind, type LotSummary, type NumberMatch, type TraceGraph, type TraceQc } from '@albert/shared';
import { api, errorText, verifiedPdf } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { PageHeader } from '../components/PageHeader';
import { StatusTag } from '../components/StatusTag';
import { downloadExcel, exportFileName, saveBlob } from '../lib/excel';
import { formatDate, formatDecimal } from '../lib/format';

type Node = TreeDataNode & { label: string; quantity?: string; children?: Node[] };
const node = (key: string, label: string, title?: ReactNode, children?: Node[], quantity?: string): Node =>
  ({ key, label, title: title ?? label, children, quantity });

function Document({ kind, id, label }: { kind: LookupKind; id: string; label: string }) {
  const { can } = useAuth();
  const ref = DocumentLinks[kind];
  return can(ref.permission) || (kind === 'LOT' && can('qa.trace.view')) ? <Link to={`${ref.path}?id=${id}`}>{label}</Link> : <>{label}</>;
}

function quality(key: string, q: TraceQc): Node[] {
  return [
    ...q.coas.map((c) => {
      const label = `CoA ${c.number} v${c.version}`;
      return node(`${key}:coa:${c.id}`,label,<Document kind="COA" id={c.id} label={label} />);
    }),
    ...q.results.map((r, i) => node(`${key}:test:${i}`,
      `${r.test}: ${r.value} · ${r.passed ? 'Pass' : 'Fail'} · ${r.invalidated ? 'Invalidated' : r.reviewed ? 'Reviewed' : 'Awaiting review'}`)),
    ...q.oos.map((o) => {
      const label = `OOS ${o.number} · ${o.status}`;
      return node(`${key}:oos:${o.id}`,label,<Document kind="OOS" id={o.id} label={label} />);
    }),
  ];
}

function trees(graph: TraceGraph, canOpenFormula: boolean) {
  const backward = graph.batches.map((b) => {
    const key = `batch:${b.id}`;
    const label = `Batch ${b.number} · ${b.product} · ${b.status}`;
    const formula = `Formula version ${b.formulaVersion}`;
    return node(key,label,<Document kind="BATCH" id={b.id} label={label} />,[
      node(`${key}:formula`,formula,canOpenFormula ? <Link to={`/master/formulas?id=${b.formulaId}`}>{formula}</Link> : formula),
      ...b.records.map((r) => {
        const label = `Batch manufacturing record v${r.version} · ${r.status}`;
        return node(`${key}:bmr:${r.id}`,label,<Document kind="BATCH" id={b.id} label={label} />);
      }),
      ...b.deviations.map((d) => {
        const label = `Deviation ${d.number} · ${d.category} · ${d.status}`;
        return node(`${key}:dev:${d.id}`,label,<Document kind="DEV" id={d.id} label={label} />);
      }),
      ...b.outputs.map((l) => {
        const label = `Output lot ${l.number}`;
        return node(`${key}:output:${l.id}`,label,<Document kind="LOT" id={l.id} label={label} />,quality(`${key}:output:${l.id}`,l.qc));
      }),
      ...b.materials.map((l) => {
        const id = `${key}:material:${l.id}`;
        const label = `${l.number} · ${l.item} · issued ${formatDecimal(l.issued,4)} ${l.unit} · returned ${formatDecimal(l.returned,4)} ${l.unit}`;
        return node(id,label,<Document kind="LOT" id={l.id} label={label} />, [
          ...(l.assay ? [node(`${id}:assay`,`Assay ${l.assay}%`)] : []),
          ...(l.planPotency ? [node(`${id}:potency`,`Potency recorded on batch plan ${l.planPotency}%`)] : []),
          ...(l.receipt ? [node(`${id}:receipt`, l.receipt.number, <Document kind="GRN" id={l.receipt.id} label={l.receipt.number} />, [
            node(`${id}:vendor`, `Vendor ${l.receipt.vendor}`),
            node(`${id}:manufacturer`, `Manufacturer ${l.receipt.manufacturer ?? 'not recorded'}${l.receipt.manufacturerBatch ? ` · batch ${l.receipt.manufacturerBatch}` : ''}`),
          ])] : [node(`${id}:receipt`,'No linked goods receipt')]),
          ...quality(id,l.qc),
        ],l.issued);
      }),
    ]);
  });
  if (graph.lotQc && graph.lot) {
    const label = `Selected lot ${graph.lot.number} · ${graph.lot.item}`;
    backward.unshift(node('selected-lot',label,undefined,quality('selected-lot',graph.lotQc)));
  }
  const known = new Set<string>();
  const outputNodes = (lots: LotSummary[], base: string) => lots.map((lot) => {
    known.add(lot.id);
    const key = `${base}:${lot.id}`;
    const label = `FG lot ${lot.number} · ${lot.status}`;
    return node(key,label,<Document kind="LOT" id={lot.id} label={label} />,
      graph.deliveries.filter((entry) => entry.lotId === lot.id).map((delivery) => {
        const id = `${key}:delivery:${delivery.deliveryId}`;
        const label = `${delivery.number} · ${delivery.customer} · ${formatDecimal(delivery.quantity,4)} ${lot.unit}`;
        return node(id,label,<Document kind="DO" id={delivery.deliveryId} label={label} />,delivery.invoices.map((invoice) => {
          const label = `${invoice.number} · ${formatDecimal(invoice.quantity,4)} ${invoice.unit} · ${invoice.status}`;
          return node(`${id}:invoice:${invoice.id}`,label,<Document kind="SI" id={invoice.id} label={label} />,undefined,invoice.quantity);
        }),delivery.quantity);
      }));
  });
  const forward = graph.batches.map((batch) => {
    const label = `Batch ${batch.number} · ${batch.product}`;
    return node(`forward:${batch.id}`,label,<Document kind="BATCH" id={batch.id} label={label} />,outputNodes(batch.outputs,`fg:${batch.id}`));
  });
  forward.push(...outputNodes(graph.affectedLots.filter((lot) => !known.has(lot.id)),'other-fg'));
  return { backward, forward };
}

function exportRows(nodes: Node[], direction: string, parent = ''): { direction: string; parent: string; entry: string; quantity: string }[] {
  return nodes.flatMap((n) => [
    { direction, parent, entry: n.label, quantity: n.quantity ?? '' },
    ...exportRows(n.children ?? [], direction, n.label),
  ]);
}

export function TraceabilityPage() {
  const { can, user } = useAuth();
  const { message } = App.useApp();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [params, setParams] = useSearchParams();
  const target = TraceTarget.safeParse({ kind: params.get('kind'), id: params.get('id') });
  const path = target.success ? `kind=${target.data.kind}&id=${target.data.id}` : '';
  const matches = useQuery({ queryKey: ['trace-search', user?.id, query], enabled: query.length >= 2,
    queryFn: () => api<NumberMatch[]>(`/traceability/search?q=${encodeURIComponent(query)}`) });
  const detail = useQuery({ queryKey: ['trace', user?.id, path], enabled: !!path,
    queryFn: () => api<TraceGraph>(`/traceability/graph?${path}`) });
  const graph = detail.data;
  const data = graph && trees(graph,can('master.view'));
  async function exportTrace() {
    if (!graph || !data) return;
    try {
      await downloadExcel(exportFileName(`Trace ${graph.target.number}`,graph.asOf),'Traceability',[
        { title:'Direction',value:(r) => r.direction }, { title:'Parent',value:(r) => r.parent },
        { title:'Record',value:(r) => r.entry }, { title:'Quantity in base units',value:(r) => r.quantity,format:'quantity' },
      ], [...exportRows(data.backward,'Backward'),...exportRows(data.forward,'Forward')]);
    } catch (e) { void message.error(errorText(e)); }
  }
  async function downloadRecall() {
    if (!graph) return;
    setBusy(true);
    try { saveBlob(await verifiedPdf(`/traceability/recall.pdf?${path}`),`Recall-${graph.target.number.replace(/[\\/:*?"<>|]/g,'-')}.pdf`); }
    catch (e) { void message.error(errorText(e)); }
    finally { setBusy(false); }
  }
  return <>
    <PageHeader title="Traceability" extra={graph && <><Button onClick={() => void exportTrace()}>Export Excel</Button>
      <Button type="primary" loading={busy} onClick={() => void downloadRecall()}>Recall report</Button></>} />
    <Card>
      <Input.Search aria-label="Lot or batch number" placeholder="Lot or batch number" enterButton="Find" maxLength={100}
        loading={matches.isFetching} onSearch={(value) => setQuery(value.trim())} />
      {matches.isError && <Alert type="error" showIcon message={errorText(matches.error)} />}
      {matches.data && <Space wrap style={{marginTop:12}}>
        {matches.data.length ? matches.data.map((m) => <Button key={`${m.kind}:${m.id}`}
          onClick={() => setParams({ kind:m.kind,id:m.id })}>{m.number} · {m.kind === 'BATCH' ? 'Batch' : 'Lot'}</Button>)
          : <Typography.Text>No matching lots or batches.</Typography.Text>}
      </Space>}
    </Card>
    {detail.isFetching && <Typography.Paragraph>Loading trace…</Typography.Paragraph>}
    {detail.isError && <Alert type="error" showIcon message={errorText(detail.error)} />}
    {graph && data && <Card title={graph.target.number} style={{marginTop:16}}>
      <Tabs items={[['backward','Backward',data.backward],['forward','Forward',data.forward]].map(([key,label,tree]) => ({
        key: String(key), label: String(label), children: (tree as Node[]).length
          ? <Tree key={`${path}:${key}`} treeData={tree as Node[]} defaultExpandAll selectable={false} />
          : <Empty description="No linked records." />,
      }))} />
    </Card>}
  </>;
}

export function LotSummaryPage() {
  const { can, user } = useAuth();
  const [params] = useSearchParams();
  const id = params.get('id');
  const lot = useQuery({ queryKey: ['lot-summary',user?.id,id], enabled: !!id,
    queryFn: () => api<LotSummary>(`/traceability/lots/${encodeURIComponent(id!)}`) });
  const record = lot.data;
  return <>
    <PageHeader title={record ? `Lot ${record.number}` : 'Lot'} extra={record && can('qa.trace.view') &&
      <Link to={`/quality/traceability?kind=LOT&id=${record.id}`}>Open traceability</Link>} />
    {lot.isError && <Alert type="error" showIcon message={errorText(lot.error)} />}
    {record && <Card><Descriptions column={1} items={[
      { key:'item',label:'Item',children:`${record.itemCode} · ${record.item}` },
      { key:'status',label:'Status',children:<StatusTag status={record.status} /> },
      { key:'expiry',label:'Expiry',children:formatDate(record.expiry) },
      { key:'retest',label:'Retest date',children:formatDate(record.retest) },
      { key:'manufacturer',label:'Manufacturer',children:record.manufacturer },
      { key:'assay',label:'Assay',children:record.assay ? `${record.assay}%` : '' },
    ]} /></Card>}
  </>;
}
