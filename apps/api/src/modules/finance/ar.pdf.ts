import pdfmake from 'pdfmake';
import QRCode from 'qrcode';
import type { Content, TDocumentDefinitions } from 'pdfmake/interfaces';
import { Decimal } from 'decimal.js';
import type { Tx } from '../../db/client';
import { getSetting } from '../../core/settings/app-settings.service';
import { companyHeader } from '../../core/settings/company.settings';
import { deliveryAddress, salesProducts, type SalesCustomerRef } from '../masters/sales-refs.service';
import type { ArRow, InvoiceLine } from './ar.repo';
import { COMPANY_NTN, COMPANY_STRN } from './ar.settings';

pdfmake.setFonts({ Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' } });
const date = (value: string | null) => value?.split('-').reverse().join('-') ?? '';
type PrintableLine = Pick<InvoiceLine, 'itemId' | 'net' | 'tax' | 'taxRate' | 'batches' | 'tollMaterials'> & { qty: string | null };

export async function renderInvoice(tx: Tx, invoice: ArRow, customer: SalesCustomerRef, lines: PrintableLine[],
  fbrNumber: string | null = null, originalDocNo?: string) {
  const [company, ntn, strn, address, products] = await Promise.all([
    companyHeader(tx, invoice.companyId),
    getSetting<string>(tx, invoice.companyId, COMPANY_NTN),
    getSetting<string>(tx, invoice.companyId, COMPANY_STRN),
    deliveryAddress(tx, invoice.companyId, invoice.customerId),
    salesProducts(tx, invoice.companyId, lines.map((line) => line.itemId)),
  ]);
  const content: Content[] = [];
  if (company.logo) content.push({ image: company.logo, fit: [100, 55] });
  const missing = 'Not recorded';
  content.push(
    { text: company.name, fontSize: 18, bold: true }, company.address, `NTN ${ntn || missing}   STRN ${strn || missing}`,
    { text: invoice.kind === 'CREDIT_NOTE' ? 'Credit note' : invoice.kind === 'TOLL_INVOICE' ? 'Toll manufacturing invoice' : 'Sales invoice', fontSize: 14, bold: true, margin: [0, 16, 0, 5] },
    `${invoice.docNo}   ${invoice.kind === 'CREDIT_NOTE' ? 'Credit date' : 'Invoice date'} ${date(invoice.docDate)}${invoice.dueDate ? `   Due date ${date(invoice.dueDate)}` : ''}`,
    ...(originalDocNo ? [`Original invoice ${originalDocNo}`, invoice.reason ?? ''] : []),
    { text: customer.name, bold: true, margin: [0, 10, 0, 2] }, address ?? missing,
    `NTN ${customer.ntn || missing}   STRN ${customer.strn || missing}`,
    { table: { headerRows: 1, widths: ['*', 'auto', 'auto', 'auto', 'auto', 'auto'],
      body: [
        ['Product / batch', 'Qty', 'Net PKR', 'Tax %', 'Tax PKR', 'Total PKR'].map((text) => ({ text, bold: true })),
        ...lines.map((line) => [
          [products.get(line.itemId)?.name ?? line.itemId, ...line.batches.map((b) => `${b.batchNo} · ${b.lotNo} (${b.qty})`),
            ...line.tollMaterials.map((material) => `${material.name} (${material.batchNo}) · cost ${material.cost}, charge ${material.charge} PKR`)].join('\n'),
          line.qty ?? '', line.net, line.taxRate, line.tax, new Decimal(line.net).plus(line.tax).toFixed(2),
        ]),
      ] }, layout: 'lightHorizontalLines', margin: [0, 13, 0, 8] },
    { text: `Subtotal PKR ${lines.reduce((sum, line) => sum.plus(line.net), new Decimal(0)).toFixed(2)}`, alignment: 'right' },
    { text: `Sales tax PKR ${lines.reduce((sum, line) => sum.plus(line.tax), new Decimal(0)).toFixed(2)}`, alignment: 'right' },
    { text: `${invoice.kind === 'CREDIT_NOTE' ? 'Credit note' : 'Invoice'} total PKR ${invoice.total}`, bold: true, alignment: 'right', margin: [0, 4, 0, 16] },
    { table: { widths: [200], body: [[{ stack: [
      { text: 'FBR invoice no. / QR', bold: true },
      ...(fbrNumber ? [
        { text: fbrNumber, margin: [0, 3, 0, 5] } as Content,
        { image: await QRCode.toDataURL(fbrNumber, { margin: 2, width: 180 }), width: 90 } as Content,
      ] : ['FBR submission pending']),
    ] }]] } },
  );
  const doc: TDocumentDefinitions = { content, defaultStyle: { font: 'Helvetica', fontSize: 9 }, info: { title: invoice.docNo } };
  return pdfmake.createPdf(doc).getBuffer();
}
