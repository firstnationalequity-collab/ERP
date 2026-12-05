import { OpeningInvoiceRow } from '@albert/shared';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Tx } from '../../db/client';
import { importOpeningReceivable } from '../../modules/finance/opening-receivable.service';
import { importOpeningPayable } from '../../modules/procurement/opening-payable.service';
import { companyToday } from '../dates';
import { AppError } from '../errors';
import { getSetting, registerSetting } from '../settings/app-settings.service';
import { assertPeriodOpen } from '../settings/periods.service';

const OPENING_DATE = 'fin.opening_date';
registerSetting({
  key: OPENING_DATE, group: 'FINANCE', type: 'TEXT', defaultValue: '', schema: z.union([z.literal(''), z.string().date()]),
  description: 'Go-live posting date for opening balances (YYYY-MM-DD). Blank disables import. Fixed after the first opening import.',
});

const invoiceTemplate = {
  columns: ['partyId', 'legacyInvoiceNo', 'invoiceDate', 'dueDate', 'originalPkr', 'outstandingPkr'],
  example: { partyId: '1', legacyInvoiceNo: 'LEGACY-0001', invoiceDate: '2026-06-01', dueDate: '2026-07-01', originalPkr: '1000.00', outstandingPkr: '750.00' },
  notes: ['Use the customer or vendor ERP ID, and the legacy invoice number and dates. Amounts are PKR. Import only an unpaid balance greater than zero.'],
};

export const openingInvoices = {
  OPENING_CUSTOMER_INVOICES: { ...invoiceTemplate, apply: importOpeningReceivable },
  OPENING_VENDOR_INVOICES: { ...invoiceTemplate, apply: importOpeningPayable },
};

export async function openingDate(tx: Tx, companyId: string): Promise<string> {
  const date = await getSetting<string>(tx, companyId, OPENING_DATE);
  if (!date || date > companyToday()) throw new AppError('VALIDATION_FAILED', 'Finance must configure an effective go-live date before opening imports');
  await assertPeriodOpen(tx, date);
  return date;
}

export function openingInvoiceRow(cells: Record<string, unknown>, postingDate: string) {
  const row = OpeningInvoiceRow.parse(cells);
  const outstanding = new Decimal(row.outstandingPkr);
  if (row.invoiceDate > postingDate || row.dueDate < row.invoiceDate) {
    throw new AppError('VALIDATION_FAILED', 'The invoice cannot post before its invoice date; the due date cannot precede the invoice date');
  }
  if (!outstanding.isPositive() || outstanding.gt(row.originalPkr)) {
    throw new AppError('VALIDATION_FAILED', 'Outstanding PKR must be greater than zero and no more than the original amount');
  }
  return row;
}
