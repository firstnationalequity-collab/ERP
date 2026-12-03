import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import type { PartyContactKind } from '@albert/shared';
import { partyContacts } from '../../db/schema/masters';
import type { Queryable, Tx } from '../../db/client';

export type ContactRow = typeof partyContacts.$inferSelect;
const columns = { customers: partyContacts.customerId, vendors: partyContacts.vendorId };
const party = (companyId: string, kind: PartyContactKind, id: string) =>
  and(eq(partyContacts.companyId, companyId), eq(columns[kind], id));

export function list(q: Queryable, companyId: string, kind: PartyContactKind, id: string) {
  return q.select().from(partyContacts).where(party(companyId, kind, id))
    .orderBy(desc(partyContacts.isPrimary), partyContacts.name, partyContacts.id);
}

export async function find(q: Queryable, companyId: string, kind: PartyContactKind, id: string, contactId: string) {
  const [row] = await q.select().from(partyContacts).where(and(party(companyId, kind, id), eq(partyContacts.id, contactId)));
  return row;
}

export async function removePrimary(tx: Tx, companyId: string, kind: PartyContactKind, id: string, contactId?: string) {
  await tx.update(partyContacts).set({ isPrimary: false }).where(and(party(companyId, kind, id), eq(partyContacts.isPrimary, true),
    contactId ? ne(partyContacts.id, contactId) : undefined));
}

type ContactValues = Pick<ContactRow, 'name' | 'designation' | 'phone' | 'email' | 'isPrimary'>;
export async function store(tx: Tx, companyId: string, kind: PartyContactKind, partyId: string, values: ContactValues, contactId?: string) {
  const [row] = contactId
    ? await tx.update(partyContacts).set(values).where(and(party(companyId, kind, partyId), eq(partyContacts.id, contactId))).returning()
    : await tx.insert(partyContacts).values({ ...values, companyId, [kind === 'customers' ? 'customerId' : 'vendorId']: partyId }).returning();
  return row!;
}

export function customerPrimaries(q: Queryable, companyId: string, ids: string[]) {
  return q.select().from(partyContacts).where(and(eq(partyContacts.companyId, companyId),
    inArray(partyContacts.customerId, ids), eq(partyContacts.isPrimary, true)));
}
