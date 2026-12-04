import { createHash } from 'node:crypto';
import { DocumentLinks, LookupKind, type TraceGraph, type TraceTarget } from '@albert/shared';
import pdfmake from 'pdfmake';
import type { TDocumentDefinitions } from 'pdfmake/interfaces';
import { db } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { cleanFileName } from '../../core/attachments/attachments.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { companyHeader } from '../../core/settings/company.settings';
import * as repo from './trace.repo';
import { primaryCustomerContacts } from '../masters/contacts.service';

pdfmake.setFonts({ Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } });

export function findNumbers(auth: AuthContext, term: string) {
  const trace = auth.permissions.has('qa.trace.view');
  const kinds = LookupKind.filter((kind) => auth.permissions.has(DocumentLinks[kind].permission) || (kind === 'LOT' && trace));
  return repo.findNumbers(auth.companyId, term, kinds);
}

export function traceTargets(auth: AuthContext, term: string) {
  return repo.findNumbers(auth.companyId, term, ['BATCH', 'LOT']);
}

export async function lotSummary(auth: AuthContext, id: string) {
  const lot = await repo.lotSummary(auth.companyId, id);
  if (!lot) throw new AppError('NOT_FOUND', 'Lot not found');
  return lot;
}

export async function traceGraph(auth: AuthContext, target: TraceTarget) {
  const graph = await repo.graph(auth.companyId, target, companyToday());
  if (!graph) throw new AppError('NOT_FOUND', 'Lot or batch not found');
  const contacts = await primaryCustomerContacts(db, auth.companyId, graph.deliveries.map((row) => row.customerId));
  for (const delivery of graph.deliveries) delivery.contact = contacts.get(delivery.customerId) ?? null;
  return graph;
}

export async function recallPdf(auth: AuthContext, target: TraceTarget) {
  const graph = await traceGraph(auth, target);
  const header = await companyHeader(db, auth.companyId);
  const content = recallContent(graph);
  const def: TDocumentDefinitions = {
    pageOrientation: 'landscape', defaultStyle: { font: 'Helvetica', fontSize: 10 },
    info: { title: `Recall report - ${graph.target.number}` },
    content: [
      ...(header.logo ? [{ image: header.logo, fit: [100, 48] as [number, number] }] : []),
      { text: header.name, bold: true, fontSize: 16 }, header.address,
      { text: 'Recall report', bold: true, fontSize: 19, margin: [0, 10, 0, 4] },
      `${graph.target.kind === 'LOT' ? 'Lot' : 'Batch'} ${graph.target.number} | As of ${graph.asOf.split('-').reverse().join('-')}`,
      ...content,
    ],
  };
  const bytes = await pdfmake.createPdf(def).getBuffer();
  const sha = createHash('sha256').update(bytes).digest();
  return { bytes, sha256: sha.toString('hex'), digest: sha.toString('base64'), filename: cleanFileName(`Recall-${graph.target.number}.pdf`) };
}

function recallContent(graph: TraceGraph): TDocumentDefinitions['content'][] {
  const lotById = new Map(graph.affectedLots.map((lot) => [lot.id, lot]));
  const lotRows = graph.affectedLots.map((lot) => [lot.number, lot.item, lot.status, lot.expiry?.split('-').reverse().join('-') ?? '']);
  const dispatchRows = graph.deliveries.map((row) => [
    lotById.get(row.lotId)?.number ?? row.lotId, row.number, row.customer, `${row.quantity} ${lotById.get(row.lotId)?.unit ?? ''}`,
    row.contact ?? 'Not recorded', row.address ?? 'Not recorded',
  ]);
  return [
    { text: 'Affected finished-goods lots', bold: true, margin: [0, 14, 0, 5] },
    lotRows.length ? { table: { headerRows: 1, widths: ['auto', '*', 'auto', 'auto'],
      body: [['Lot', 'Product', 'Status', 'Expiry'], ...lotRows] }, layout: 'lightHorizontalLines' } : 'No finished-goods lots found.',
    { text: 'Dispatched quantities and customer contacts', bold: true, margin: [0, 14, 0, 5] },
    dispatchRows.length ? { table: { headerRows: 1, widths: ['auto', 'auto', '*', 'auto', 'auto', '*'],
      body: [['Lot', 'Delivery', 'Customer', 'Delivered', 'Contact', 'Address'], ...dispatchRows] },
      layout: 'lightHorizontalLines' } : 'No dispatched deliveries found.',
  ];
}
