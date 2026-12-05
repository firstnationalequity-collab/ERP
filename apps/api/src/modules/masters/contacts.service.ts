import type { PartyContactDto, PartyContactInput, PartyContactKind } from '@albert/shared';
import { db, inTransaction, type Queryable, type Tx } from '../../db/client';
import { txContext, type AuthContext } from '../../core/auth/auth.service';
import { AppError } from '../../core/errors';
import { findCustomer, findVendor } from './masters.repo';
import * as repo from './contacts.repo';

const partyFinders = { customers: findCustomer, vendors: findVendor };
const manageKeys = { customers: 'master.customer.manage', vendors: 'master.vendor.manage' } as const;
const dto = ({ id, name, designation, phone, email, isPrimary }: repo.ContactRow): PartyContactDto =>
  ({ id, name, designation, phone, email, isPrimary });

async function assertParty(q: Queryable, companyId: string, kind: PartyContactKind, partyId: string, lock = false) {
  if (!await partyFinders[kind](q, companyId, partyId, lock)) throw new AppError('NOT_FOUND', 'Contact party not found');
}

export async function listContacts(auth: AuthContext, kind: PartyContactKind, partyId: string) {
  await assertParty(db, auth.companyId, kind, partyId);
  return (await repo.list(db, auth.companyId, kind, partyId)).map(dto);
}

export async function writeContact(auth: AuthContext, kind: PartyContactKind, partyId: string, input: PartyContactInput, contactId?: string, transaction?: Tx) {
  if (!auth.permissions.has(manageKeys[kind])) throw new AppError('FORBIDDEN', 'Missing contact management permission');
  return inTransaction(transaction, txContext(auth, contactId ? 'edit party contact' : 'add party contact'), async (tx) => {
    await assertParty(tx, auth.companyId, kind, partyId, true);
    if (contactId && !await repo.find(tx, auth.companyId, kind, partyId, contactId)) throw new AppError('NOT_FOUND', 'Contact not found');
    if (input.isPrimary) await repo.removePrimary(tx, auth.companyId, kind, partyId, contactId);
    return dto(await repo.store(tx, auth.companyId, kind, partyId, {
      ...input, designation: input.designation ?? null, phone: input.phone ?? null, email: input.email ?? null,
    }, contactId));
  });
}

export async function primaryCustomerContacts(q: Queryable, companyId: string, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await repo.customerPrimaries(q, companyId, [...new Set(ids)]);
  return new Map(rows.map((row) => [row.customerId!, [row.name, row.designation, row.phone, row.email].filter(Boolean).join(' | ')]));
}
