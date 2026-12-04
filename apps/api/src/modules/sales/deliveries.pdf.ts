import pdfmake from 'pdfmake';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces';
import type { DispatchTransport } from '@albert/shared';
import type { Tx } from '../../db/client';
import { userNames } from '../../core/access/access.service';
import { signatureManifestations } from '../../core/esign/esign.service';
import { companyHeader } from '../../core/settings/company.settings';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { lotsByIds } from '../../engines/inventory';
import { primaryCustomerContacts } from '../masters/contacts.service';
import { deliveryAddress, salesProducts, uomCodes, type SalesCustomerRef } from '../masters/sales-refs.service';
import type { DeliveryLineRow, DeliveryRow, PickRow } from './deliveries.repo';
import type { SalesOrderLineRow, SalesOrderRow } from './sales.repo';

pdfmake.setFonts({ Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } });

const day = (value: string | null) => value?.split('-').reverse().join('-') ?? 'Not recorded';

export async function renderDeliveryNote(
  tx: Tx, companyId: string, delivery: DeliveryRow, order: SalesOrderRow, customer: SalesCustomerRef,
  lines: { line: DeliveryLineRow; salesLine: SalesOrderLineRow }[], picks: PickRow[], signatureId: string, transport: DispatchTransport,
): Promise<Buffer> {
  const company = await companyHeader(tx, companyId);
  const products = await salesProducts(tx, companyId, lines.map(({ salesLine }) => salesLine.itemId));
  const units = await uomCodes(tx, companyId, [...products.values()].map((product) => product.baseUomId));
  const lots = await lotsByIds(tx, companyId, picks.map((p) => p.lotId));
  const address = await deliveryAddress(tx, companyId, customer.id);
  const primary = (await primaryCustomerContacts(tx, companyId, [customer.id])).get(customer.id);
  const picker = delivery.pickedBy ? (await userNames(tx, [delivery.pickedBy])).get(delivery.pickedBy) : null;
  const signature = (await signatureManifestations(tx, companyId, [signatureId])).get(signatureId);
  if (!signature || !picker) throw new AppError('INVALID_TRANSITION', 'The note needs a picker and dispatch signature');

  const rows = picks.map((pick) => {
    const line = lines.find(({ line }) => line.id === pick.lineId);
    const lot = lots.get(pick.lotId);
    const product = line && products.get(line.salesLine.itemId);
    if (!lot || !product) throw new AppError('INVALID_TRANSITION', 'The note needs the recorded lot and product');
    return [product.name, lot.mfrBatchNo ?? lot.lotNo, lot.lotNo, day(lot.mfgDate), day(lot.expiryDate), `${pick.qty} ${units.get(product.baseUomId) ?? ''}`.trim()];
  });
  const content: Content[] = [];
  if (company.logo) content.push({ image: company.logo, fit: [100, 55] });
  content.push(
    { text: company.name, fontSize: 17, bold: true }, company.address,
    ...(company.drapLicenceNo ? [`DRAP licence ${company.drapLicenceNo}`] : []),
    { text: 'Delivery note', fontSize: 14, bold: true, margin: [0, 14, 0, 5] },
    `Delivery order ${delivery.docNo}     Sales order ${order.docNo}     Date ${day(companyToday())}`,
    { text: `${customer.name} (${customer.code})`, bold: true, margin: [0, 8, 0, 2] },
    address ?? 'Customer address not recorded',
    ...(primary ? [`Primary contact: ${primary}`] : []),
    `Vehicle ${transport.vehicle} | Driver ${transport.driver} | Transporter ${transport.transporter}`,
    { table: { headerRows: 1, widths: ['*', 'auto', 'auto', 'auto', 'auto', 'auto'],
      body: [['Product', 'Batch', 'Lot', 'Manufactured', 'Expires', 'Quantity'].map((text) => ({ text, bold: true })), ...rows] },
      layout: 'lightHorizontalLines', margin: [0, 14, 0, 0] },
    { columns: [
      { text: `Picked by\n${picker}` },
      { text: `Dispatch approved by\n${signature.name}` },
      { text: 'Received by\n________________' },
    ], margin: [0, 30, 0, 0] },
  );
  const doc: TDocumentDefinitions = { content, defaultStyle: { font: 'Helvetica', fontSize: 9 }, info: { title: `Delivery note ${delivery.docNo}` } };
  return pdfmake.createPdf(doc).getBuffer();
}
