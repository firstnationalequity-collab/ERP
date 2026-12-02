import { Decimal } from 'decimal.js';
import { db } from '../../db/client';
import type { AuthContext } from '../../core/auth/auth.service';
import { companyToday } from '../../core/dates';
import { AppError } from '../../core/errors';
import { money } from '../../engines/inventory';
import { salesCustomers } from '../masters/sales-refs.service';
import * as repo from './ar.repo';

function reportDate(asOf = companyToday()) {
  if (asOf > companyToday()) throw new AppError('VALIDATION_FAILED', 'The report date cannot be in the future');
  return asOf;
}

async function customerRef(auth: AuthContext, id: string) {
  const customer = (await salesCustomers(db, auth.companyId, [id])).get(id);
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found');
  return customer;
}

export async function receiptProposal(auth: AuthContext, customerId: string, date?: string) {
  const asOf = reportDate(date);
  await customerRef(auth, customerId);
  return (await repo.receivables(db, auth.companyId, asOf, customerId))
    .filter((row) => new Decimal(row.open).gt(0))
    .sort((a, b) => a.doc_date.localeCompare(b.doc_date) || a.id.length - b.id.length || a.id.localeCompare(b.id))
    .map((row) => ({ id: row.id, docNo: row.doc_no, docDate: row.doc_date, dueDate: row.due_date, open: money(row.open) }));
}

export async function customerLedger(auth: AuthContext, customerId: string, date?: string) {
  const asOf = reportDate(date);
  const customer = await customerRef(auth, customerId);
  let running = new Decimal(0);
  const rows = (await repo.ledger(db, auth.companyId, asOf, customerId)).map((row) => {
    running = running.plus(row.debit).minus(row.credit);
    return { ...row, balance: money(running) };
  });
  return { asOf, customer: customer.name, total: money(running), rows };
}

const buckets = ['0–30', '31–60', '61–90', '90+'] as const;
export async function ageing(auth: AuthContext, customerId?: string, date?: string) {
  const asOf = reportDate(date);
  if (customerId) await customerRef(auth, customerId);
  const amounts = await repo.receivables(db, auth.companyId, asOf, customerId);
  const advances = await repo.receiptAdvances(db, auth.companyId, asOf, customerId);
  const customers = await salesCustomers(db, auth.companyId, [...amounts.map((row) => row.customer_id), ...advances.map((row) => row.customer_id)]);
  const totals = buckets.map(() => new Decimal(0));
  const rows = amounts.flatMap((row) => {
    const open = new Decimal(row.open);
    if (open.isZero()) return [];
    const bucket = row.days_past <= 30 ? 0 : row.days_past <= 60 ? 1 : row.days_past <= 90 ? 2 : 3;
    if (open.gt(0)) totals[bucket] = totals[bucket]!.plus(open);
    return [{ id: row.id, customerId: row.customer_id, customerName: customers.get(row.customer_id)?.name,
      docNo: row.doc_no, dueDate: row.due_date, daysPastDue: Math.max(0, row.days_past), open: money(open),
      bucket: open.gt(0) ? buckets[bucket] : 'Credit balance' }];
  });
  return {
    asOf, rows, totals: buckets.map((bucket, i) => ({ bucket, amount: money(totals[i]!) })),
    advances: advances.map((row) => ({ customerId: row.customer_id, customerName: customers.get(row.customer_id)?.name, amount: money(row.advance) })),
  };
}
