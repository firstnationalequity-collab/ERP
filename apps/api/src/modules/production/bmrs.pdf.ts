import { Decimal } from 'decimal.js';
import pdfmake from 'pdfmake';
import type { Content, TDocumentDefinitions, TableCell } from 'pdfmake/interfaces';
import type { Tx } from '../../db/client';
import { userNames } from '../../core/access/access.service';
import { AppError } from '../../core/errors';
import { signatureManifestations } from '../../core/esign/esign.service';
import { companyHeader } from '../../core/settings/company.settings';
import { lotsByIds } from '../../engines/inventory';
import { deviationsForBatch } from '../qa/deviations.service';
import { productionFormula, productionItemNames, productionLineRefs, productionProduct, productionUomCodes } from '../masters/production-refs.service';
import { lotPotency } from './potency';
import * as repo from './production.repo';

pdfmake.setFonts({ Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } });

const timestamp = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Karachi', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const pkt = (at: Date) => `${timestamp.format(at).replaceAll('/', '-').replace(',', '')} PKT`;
const date = (day: string) => day.split('-').reverse().join('-');
const missing = 'Not recorded';
const pct = (v: string | null) => v === null ? missing : `${v}%`;
const section = (text: string): Content => ({ text, style: 'section', headlineLevel: 1 });
const table = (headers: string[], widths: (number | '*')[], rows: TableCell[][]): Content => ({
  table: { headerRows: 1, widths, body: [headers.map((text) => ({ text, bold: true, fillColor: '#edf1f5' })), ...rows] },
  layout: 'lightHorizontalLines',
});
const entry = (heading: string, lines: string[]): Content => ({
  stack: [{ text: heading, style: 'entry', headlineLevel: 1 }, ...lines.map((text) => ({ text, margin: [0, 0, 0, 2] as [number, number, number, number] }))],
  margin: [0, 4, 0, 2],
});

export async function renderBatchRecord(
  tx: Tx, order: repo.ProductionOrderRow, output: repo.ProductionOutputRow, version: number, reason: string | null,
): Promise<Buffer> {
  const { companyId } = order;
  const company = await companyHeader(tx, companyId);
  const product = await productionProduct(tx, companyId, order.productId);
  const formula = await productionFormula(tx, companyId, order.formulaId);
  if (!product || !formula) throw new AppError('NOT_FOUND', 'The batch product or formula version is missing');

  const materials = await repo.materialsOf(tx, [order.id]);
  const plan = await repo.lotPlanOf(tx, order.id);
  const issues = await repo.issuesOf(tx, order.id);
  const stages = await repo.stagesOf(tx, order.id);
  const clearances = await repo.clearancesOf(tx, order.id);
  const close = await repo.findClose(tx, order.id);
  const deviations = await deviationsForBatch(tx, companyId, order.id);
  const lots = await lotsByIds(tx, companyId, [...plan.map((l) => l.lotId), ...(output.lotId ? [output.lotId] : [])]);
  const items = await productionItemNames(tx, companyId, [...materials.map((m) => m.itemId), output.itemId]);
  const uoms = await productionUomCodes(tx, companyId, [order.batchUomId]);
  const lines = await productionLineRefs(tx, companyId, [
    ...stages.flatMap((s) => s.productionLineId ? [s.productionLineId] : []),
    ...clearances.map((c) => c.productionLineId),
  ]);
  const signatures = await signatureManifestations(tx, companyId, [
    ...issues.flatMap((i) => [i.doerEsignId, i.verifyEsignId]),
    ...plan.flatMap((p) => (p.extraEsignId ? [p.extraEsignId] : [])),
    ...stages.map((s) => s.signEsignId),
    ...clearances.flatMap((c) => [c.doerEsignId, c.checkEsignId]),
    output.doerEsignId, output.checkEsignId,
  ]);
  const names = await userNames(tx, [...issues.filter((i) => i.kind === 'RETURN').map((i) => i.createdBy), ...(close ? [close.createdBy] : [])]);
  const recordedBy = (id: string, at: Date) => `${names.get(id) ?? id} · ${pkt(at)}`;
  const signedBy = (id: string | null) => {
    const signature = id ? signatures.get(id) : undefined;
    return signature ? `${signature.name} · ${pkt(signature.at)}` : missing;
  };
  const lineName = (id: string | null) => id === null ? missing : lines.get(id)?.code ?? id;
  const lotName = (id: string) => lots.get(id)?.lotNo ?? id;
  const planById = new Map(plan.map((row) => [row.id, row]));
  const materialById = new Map(materials.map((row) => [row.id, row]));

  const potency: Content[] = materials.filter((m) => m.isApi).flatMap((m) => {
    const item = items.get(m.itemId);
    const unit = item?.uomCode ?? '';
    let remaining = new Decimal(m.theoreticalQty);
    const rows = plan.filter((l) => l.materialId === m.id).map((l): TableCell[] => {
      const exact = lotPotency(m.assayBasis ?? 'AS_IS', l.plannedAssayPct, l.plannedWaterPct);
      const active = exact === null ? null : new Decimal(l.plannedQty).mul(exact).div(100);
      const theoretical = active === null ? missing : Decimal.min(remaining, active).toFixed(4);
      if (active !== null) remaining = Decimal.max(0, remaining.minus(active));
      return [
        lotName(l.lotId), theoretical, pct(l.plannedAssayPct), pct(l.plannedWaterPct), pct(l.potencyPct), l.plannedQty,
      ];
    });
    return [
      entry(`API ${item?.code ?? m.itemId} · ${item?.name ?? ''}`, [
        `Assay basis  ${m.assayBasis ?? missing}     Theoretical  ${m.theoreticalQty} ${unit}     Adjusted  ${m.adjustedQty ?? missing} ${unit}`,
      ]),
      table(['Lot', `Theoretical share (${unit})`, 'Assay', 'Water', 'Potency', `Adjusted (${unit})`], ['*', 80, 68, 68, 56, 70], rows),
    ];
  });
  const filler = materials.find((m) => m.isFiller);
  let fillerText = 'No filler compensation recorded';
  if (filler && filler.adjustedQty !== null) {
    const item = items.get(filler.itemId);
    const difference = new Decimal(filler.theoreticalQty).minus(filler.adjustedQty).toFixed(4);
    fillerText = `${item?.code ?? filler.itemId} · Theoretical ${filler.theoreticalQty}, adjusted ${filler.adjustedQty}, reduction ${difference} ${item?.uomCode ?? ''}`;
  }
  const isExtraIssue = (i: (typeof issues)[number]) => i.kind === 'ISSUE' && planById.get(i.orderLotId)!.isExtra;
  const movementRows = issues.filter((i) => !isExtraIssue(i)).map((i): TableCell[] => {
    const planned = planById.get(i.orderLotId)!;
    const material = materialById.get(planned.materialId)!;
    const item = items.get(material.itemId);
    return [
      `${i.kind}\n${item?.code ?? material.itemId}\n${lotName(planned.lotId)}`,
      `${i.qty} ${item?.uomCode ?? ''}`,
      i.kind === 'ISSUE' ? signedBy(i.doerEsignId) : recordedBy(i.createdBy, i.createdAt),
      i.kind === 'ISSUE' ? signedBy(i.verifyEsignId) : 'No checker recorded',
      i.reason ?? '',
    ];
  });
  // Extra issuances (0075): beyond the lot plan, with the reason and the Production Manager's authorisation.
  const extraRows = issues.filter(isExtraIssue).map((i): TableCell[] => {
    const planned = planById.get(i.orderLotId)!;
    const material = materialById.get(planned.materialId)!;
    const item = items.get(material.itemId);
    return [
      `Line ${material.lineNo}
${item?.code ?? material.itemId}
${lotName(planned.lotId)}`,
      `${i.qty} ${item?.uomCode ?? ''}`,
      planned.extraReason ?? '',
      signedBy(planned.extraEsignId),
      signedBy(i.doerEsignId),
      signedBy(i.verifyEsignId),
    ];
  });
  const stageById = new Map(stages.map((s) => [s.id, s]));
  const clearanceRows = clearances.map((c): TableCell[] => {
    const stage = stageById.get(c.batchStageId)!;
    return [
      `${stage.stageNo}. ${stage.name}\n${lineName(c.productionLineId)}`,
      signedBy(c.doerEsignId),
      signedBy(c.checkEsignId),
      [c.status, c.notes, c.rejectReason].filter(Boolean).join('\n'),
    ];
  });
  const outputUnit = items.get(output.itemId)?.uomCode ?? '';
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [40, 40, 40, 50],
    defaultStyle: { font: 'Helvetica', fontSize: 9, lineHeight: 1.15 },
    styles: {
      section: { bold: true, fontSize: 11, color: '#243b53', margin: [0, 11, 0, 4] },
      entry: { bold: true, margin: [0, 0, 0, 3] },
    },
    info: { title: `Batch manufacturing record ${order.batchNo} v${version}`, creator: 'Albert ERP' },
    footer: (page, pages) => ({
      text: `${order.batchNo} · BMR version ${version} · Page ${page} of ${pages} · Albert ERP`,
      alignment: 'center', fontSize: 7, color: '#666666',
    }),
    pageBreakBefore: (node, container) => node.headlineLevel === 1 && container.getFollowingNodesOnPage().length === 0,
    content: [
      {
        columns: [
          ...(company.logo ? [{ image: company.logo, fit: [70, 45] as [number, number], width: 80 }] : []),
          { stack: [{ text: company.name, bold: true, fontSize: 12 }, company.address, `DRAP licence  ${company.drapLicenceNo}`] },
          { stack: [{ text: order.batchNo, bold: true, fontSize: 12 }, `Version ${version}`], alignment: 'right', width: 130 },
        ],
      },
      { text: 'BATCH MANUFACTURING RECORD', alignment: 'center', bold: true, fontSize: 15, margin: [0, 12, 0, 6] },
      ...(reason ? [{ text: `Supersedes version ${version - 1} · ${reason}`, alignment: 'center' as const, margin: [0, 0, 0, 6] as [number, number, number, number] }] : []),
      entry('Batch details', [
        `Batch number  ${order.batchNo}     Product  ${product.code} · ${product.name}`,
        `Formula version  ${formula.version}     Batch size  ${order.batchSize} ${uoms.get(order.batchUomId) ?? ''}`,
        `Batch status  ${order.status}`,
      ]),
      section('API potency calculation'),
      ...(potency.length ? potency : ['No API lots recorded']),
      entry('Filler compensation', [fillerText]),
      section('Material issues and returns'),
      table(['Movement / lot', 'Quantity', 'Doer', 'Checker', 'Return reason'], [94, 64, '*', '*', 86], movementRows),
      section('Extra issuances (beyond the lot plan)'),
      extraRows.length
        ? table(['Line / lot', 'Quantity', 'Reason', 'Authorised by (Production Manager)', 'Doer', 'Checker'], [70, 52, '*', 90, 80, 80], extraRows)
        : 'No extra issuances',
      section('Line clearances'),
      clearanceRows.length ? table(['Stage / line', 'Cleared by', 'Checked by', 'Outcome and notes'], [115, '*', '*', 128], clearanceRows) : 'No line clearances recorded',
      section('Stage sign-offs and resource hours'),
      ...stages.map((s) => entry(`${s.stageNo}. ${s.name} · ${lineName(s.productionLineId)}`, [
        `Signed by  ${signedBy(s.signEsignId)}`,
        `Machine hours  ${s.machineHours ?? missing}     Labour hours  ${s.labourHours ?? missing}`,
        `IPC notes  ${s.ipcNotes ?? missing}`,
      ])),
      section('Output and yield'),
      {
        stack: [
          `FG lot  ${output.lotId ? lotName(output.lotId) : missing}     Output  ${output.qty} ${outputUnit}     Theoretical  ${output.theoreticalQty} ${outputUnit}`,
          { text: `Yield  ${pct(output.yieldPct)}     Range  ${pct(output.yieldMinPct)} to ${pct(output.yieldMaxPct)}     ${output.yieldInRange ? 'Within range' : 'OUTSIDE RANGE'}`, bold: true, color: output.yieldInRange ? '#243b53' : '#a12622' },
          `Manufactured  ${date(output.mfgDate)}     Expiry  ${date(output.expiryDate)}`,
          `Recorded by  ${signedBy(output.doerEsignId)}`,
          `Verified by  ${signedBy(output.checkEsignId)}`,
        ],
      },
      section('Batch close'),
      ...(close ? [
        `Close date  ${date(close.closeDate)}     Approver  ${recordedBy(close.createdBy, close.createdAt)}`,
        `Conversion cost  PKR ${close.conversionCost}     Final batch cost  PKR ${close.batchCost}`,
      ] : ['Batch close not yet recorded']),
      section('Deviations'),
      deviations.length
        ? table(['Deviation', 'Category', 'Status', 'Conclusion'], [90, 112, 75, '*'],
            deviations.map((d) => [d.docNo, d.category, d.status, d.conclusion ?? missing]))
        : 'None recorded',
    ],
  };
  return pdfmake.createPdf(doc).getBuffer();
}
