import { EnquiryStatus, type CreateEnquiry, type CreateQuotationRequest, type EnquiryQuery } from '@albert/shared';
import { Decimal } from 'decimal.js';
import { db, withTransaction, type Tx } from '../../db/client';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { nextDocNo } from '../../core/settings/numbering.service';
import { defineTransitions, recordInitialStatus, transition } from '../../core/transition/transition';
import { assertSalesCustomer, assertSalesProducts, assertSalesUnit } from '../masters/sales-refs.service';
import * as repo from './enquiries.repo';

const moves = defineTransitions<EnquiryStatus>({
  entityTable: 'sales.enquiries', statuses: EnquiryStatus,
  moves: [
    { from: null, to: 'OPEN', permission: 'sales.quotation.manage' },
    { from: 'OPEN', to: 'CONVERTED', permission: 'sales.quotation.manage' },
    { from: 'OPEN', to: 'CANCELLED', permission: 'sales.quotation.manage' },
  ],
});

export const listEnquiries = (auth: AuthContext, filters: EnquiryQuery) => repo.list(db, auth.companyId, filters);

export async function getEnquiry(auth: AuthContext, id: string) {
  const row = await repo.find(db, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Customer enquiry not found');
  return row;
}

export async function createEnquiry(auth: AuthContext, input: CreateEnquiry) {
  const id = await withTransaction(txContext(auth, 'record customer enquiry'), async (tx) => {
    await assertSalesCustomer(tx, auth.companyId, input.customerId);
    const products = await assertSalesProducts(tx, auth.companyId, input.customerId, [input.itemId]);
    await assertSalesUnit(tx, auth.companyId, products.get(input.itemId)!, input.uomId);
    const id = await repo.insert(tx, input, await nextDocNo(tx, 'CUSTOMER_ENQUIRY'));
    await recordInitialStatus(tx, moves, { entityId: id, to: 'OPEN', actor: auth });
    return id;
  });
  return getEnquiry(auth, id);
}

export async function validateEnquiryQuotation(tx: Tx, auth: AuthContext, id: string, input: CreateQuotationRequest) {
  const row = await repo.lock(tx, auth.companyId, id);
  if (!row) throw new AppError('NOT_FOUND', 'Customer enquiry not found');
  if (row.status !== 'OPEN') throw new AppError('INVALID_TRANSITION', 'Only an open enquiry can be converted');
  const [line] = input.lines;
  if (row.customerId !== input.customerId || input.lines.length !== 1 || !line || line.itemId !== row.itemId ||
      line.uomId !== row.uomId || !new Decimal(line.qty).eq(row.qty)) {
    throw new AppError('VALIDATION_FAILED', 'Keep the enquiry customer, product, unit and quantity on its first quotation');
  }
}

export async function markEnquiryConverted(tx: Tx, auth: AuthContext, id: string, quotationId: string) {
  await transition(tx, moves, { entityId: id, actor: auth, to: 'CONVERTED', alsoSet: { quotation_id: quotationId } });
}

export async function cancelEnquiry(auth: AuthContext, id: string, reason: string) {
  await withTransaction(txContext(auth, reason), (tx) =>
    transition(tx, moves, { entityId: id, actor: auth, to: 'CANCELLED', reason }));
  return getEnquiry(auth, id);
}
