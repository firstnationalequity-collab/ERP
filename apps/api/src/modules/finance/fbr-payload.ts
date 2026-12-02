import { Decimal } from 'decimal.js';
import { env } from '../../config/env';
import { COMPANY_ADDRESS, COMPANY_NAME } from '../../core/settings/company.settings';
import { getSetting } from '../../core/settings/app-settings.service';
import type { Queryable } from '../../db/client';
import { billingAddress, salesCustomers, salesProducts } from '../masters/sales-refs.service';
import { COMPANY_NTN, COMPANY_STRN } from './ar.settings';
import * as ar from './ar.repo';
import { FbrSubmissionError, type FbrPayload } from './fbr-client';
import type { FbrRow } from './fbr.repo';

export async function buildFbrPayload(q: Queryable, submission: FbrRow, originalFbrNo: string | null): Promise<FbrPayload> {
  const { companyId, documentId } = submission;
  const doc = await ar.document(q, companyId, documentId);
  if (!doc || !doc.journalId || doc.kind === 'CUSTOMER_RECEIPT') throw new FbrSubmissionError('No posted invoice or credit note found', 'rejected');
  const originalLines = await ar.invoiceLines(q, doc.invoiceId ?? doc.id);
  const creditLines = doc.kind === 'CREDIT_NOTE' ? await ar.creditLines(q, doc.id) : null;
  const products = await salesProducts(q, companyId, originalLines.map((line) => line.itemId));
  const buyer = (await salesCustomers(q, companyId, [doc.customerId])).get(doc.customerId);
  const address = await billingAddress(q, companyId, doc.customerId);
  if (!buyer) throw new FbrSubmissionError('Buyer master is missing', 'rejected');

  const byLine = new Map(originalLines.map((line) => [line.id, line]));
  const lines = creditLines ? creditLines.map((credit) => {
    const source = byLine.get(credit.invoiceLineId);
    if (!source) throw new FbrSubmissionError('Credit note is missing its original invoice line', 'rejected');
    return { itemId: source.itemId, quantity: credit.qty, rate: source.taxRate, net: credit.net, tax: credit.tax };
  }) : originalLines.map((line) => ({
    itemId: line.itemId, quantity: line.baseQty, rate: line.taxRate, net: line.net, tax: line.tax,
  }));
  const invoiceKind = doc.invoiceId ? (await ar.document(q, companyId, doc.invoiceId))?.kind : doc.kind;
  const saleType = invoiceKind === 'TOLL_INVOICE' ? env.FBR_TOLL_SALE_TYPE : env.FBR_SALE_TYPE;
  const items = lines.map((line) => {
    const product = products.get(line.itemId);
    if (!product?.hsCode) throw new FbrSubmissionError(`Missing HS code for product ${product?.code ?? line.itemId}`, 'rejected');
    if (!product.fbrUom) throw new FbrSubmissionError(`Missing FBR UoM for product ${product.code}`, 'rejected');
    return {
      hsCode: product.hsCode, productDescription: product.name, uoM: product.fbrUom,
      quantity: line.quantity, rate: `${new Decimal(line.rate).toFixed()}%`,
      valueSalesExcludingST: line.net, salesTaxApplicable: line.tax,
      totalValues: new Decimal(line.net).plus(line.tax).toFixed(2),
      // TODO(PRAL): confirm additional taxes, fixed retail price and SRO fields for the approved pharma scenario.
      fixedNotifiedValueOrRetailPrice: 0, salesTaxWithheldAtSource: 0, extraTax: 0, furtherTax: 0,
      fedPayable: 0, discount: 0, saleType: saleType ?? '', sroScheduleNo: '', sroItemSerialNo: '',
    };
  });
  if (!items.length) throw new FbrSubmissionError('The document has no FBR lines', 'rejected');
  const ntn = await getSetting<string>(q, companyId, COMPANY_NTN);
  const strn = await getSetting<string>(q, companyId, COMPANY_STRN);
  const sellerName = await getSetting<string>(q, companyId, COMPANY_NAME);
  const sellerAddress = await getSetting<string>(q, companyId, COMPANY_ADDRESS);
  const real = submission.connector === 'PRAL';
  if (real && (!ntn || sellerAddress.startsWith('[') || !env.FBR_SELLER_PROVINCE || !address?.province || !saleType ||
      (submission.mode === 'sandbox' && !env.FBR_SANDBOX_SCENARIO_ID))) {
    throw new FbrSubmissionError('Complete seller and buyer addresses, seller NTN, and the PRAL sale type and sandbox scenario', 'rejected');
  }
  if (creditLines && !originalFbrNo) throw new FbrSubmissionError('The original invoice needs an FBR number in this connector and mode', 'retry');
  // TODO(PRAL): confirm the enabled document type for ERP credit notes (published examples use Debit Note)
  // and its price-only adjustments, which have no returned quantity. Never invent a quantity or submit a guessed type.
  if (real && creditLines && (!env.FBR_CREDIT_NOTE_TYPE || lines.some((line) => line.quantity === null))) {
    throw new FbrSubmissionError('Confirm the PRAL credit-note type and approved treatment for credits without a returned quantity', 'rejected');
  }
  // TODO(PRAL): confirm grouping of toll conversion and Albert-supplied materials for the configured toll sale type.

  const sum = (column: 'net' | 'tax') => lines.reduce((total, line) => total.plus(line[column]), new Decimal(0)).toFixed(2);
  return {
    reference: doc.docNo,
    seller: { ntn, strn }, buyer: { ntn: buyer.ntn, strn: buyer.strn, cnic: buyer.cnic },
    totals: { net: sum('net'), tax: sum('tax'), gross: doc.total },
    pral: {
      // TODO(PRAL): confirm a distinct ERP invoice-number field, separate STRN fields, and the buyer registration source.
      // The published POST uses invoiceRefNo for adjustments and a combined NTN/CNIC field, not the ERP invoice number.
      invoiceType: creditLines ? (env.FBR_CREDIT_NOTE_TYPE || 'Credit Note') : 'Sale Invoice',
      invoiceDate: doc.docDate, invoiceRefNo: originalFbrNo ?? '',
      sellerNTNCNIC: ntn, sellerBusinessName: sellerName, sellerProvince: env.FBR_SELLER_PROVINCE ?? '', sellerAddress,
      buyerNTNCNIC: (buyer.ntn ?? buyer.cnic ?? '').replaceAll('-', ''), buyerBusinessName: buyer.name,
      buyerProvince: address?.province ?? '', buyerAddress: address?.address ?? '',
      buyerRegistrationType: buyer.strn ? 'Registered' : 'Unregistered',
      ...(submission.mode === 'sandbox' && env.FBR_SANDBOX_SCENARIO_ID ? { scenarioId: env.FBR_SANDBOX_SCENARIO_ID } : {}),
      items,
    },
  };
}
