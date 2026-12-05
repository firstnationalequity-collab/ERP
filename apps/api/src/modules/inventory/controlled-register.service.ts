// Controlled-substance register (API-06, owner 2026-12-05; 0109): receipts, issues and balance per lot of a controlled
// item for a period, read from the stock ledger (engines/inventory). Read-only; nothing is stored for it.
import { Decimal } from 'decimal.js';
import type { ControlledRegisterDto, ControlledRegisterLot, ControlledRegisterQuery, StockMovementType } from '@albert/shared';
import { db } from '../../db/client';
import { AppError } from '../../core/errors';
import type { AuthContext } from '../../core/auth/auth.service';
import { userNames } from '../../core/access/access.service';
import { controlledRegister } from '../../engines/inventory';
import { controlledItems } from '../masters/controlled.service';

const q4 = (v: Decimal.Value) => new Decimal(v).toFixed(4);

export async function getControlledRegister(auth: AuthContext, query: ControlledRegisterQuery): Promise<ControlledRegisterDto> {
  const [item] = await controlledItems(db, auth.companyId, [query.itemId]);
  if (!item) throw new AppError('VALIDATION_FAILED', 'The register is kept for controlled items only', { field: 'itemId' });
  const rows = await controlledRegister(db, auth.companyId, item.id, query.from, query.to);
  if (rows.length > 20000) throw new AppError('VALIDATION_FAILED', 'Too many movements: choose a shorter period');
  const names = await userNames(db, rows.flatMap((r) => (r.createdBy ? [r.createdBy] : [])));
  const lots = new Map<string, ControlledRegisterLot>();
  for (const r of rows) {
    let lot = lots.get(r.lotId);
    if (!lot) {
      lot = { lotId: r.lotId, lotNo: r.lotNo, status: r.status, owner: r.ownerType === 'OWN' ? 'COMPANY' : 'CUSTOMER', opening: q4(r.opening), receipts: '0', issues: '0', closing: q4(r.opening), entries: [] };
      lots.set(r.lotId, lot);
    }
    if (!r.movementId) continue;
    const qty = new Decimal(r.qty!);
    if (qty.gt(0)) lot.receipts = q4(qty.plus(lot.receipts));
    else lot.issues = q4(qty.neg().plus(lot.issues));
    lot.closing = q4(r.balance!);
    lot.entries.push({
      movementId: r.movementId, date: r.date!, movementType: r.movementType as StockMovementType, refDocType: r.refDocType!, refDocId: r.refDocId!,
      qty: q4(qty), balance: q4(r.balance!), postedBy: names.get(r.createdBy!) ?? '',
    });
  }
  const all = [...lots.values()];
  const sum = (pick: (l: ControlledRegisterLot) => string) => q4(all.reduce((t, l) => t.plus(pick(l)), new Decimal(0)));
  return {
    item, from: query.from, to: query.to,
    opening: sum((l) => l.opening), receipts: sum((l) => l.receipts), issues: sum((l) => l.issues), closing: sum((l) => l.closing),
    lots: all,
  };
}
