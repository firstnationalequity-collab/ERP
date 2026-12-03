// Inventory control account per item category (core enhancement 1, owner 03-12-2026; 0074).
//
// The Finance Manager (fin.inventory_account.map) maps each item category (RM, PM, API / excipient, consumables, FG,
// ...) to one active postable ASSET account, with an e-signature (APPROVED) and a reason. engines/posting takes every
// INVENTORY line's account from this map; a category with no account refuses stock postings
// (INVENTORY_ACCOUNT_NOT_MAPPED). A remap of a category holding own stock posts, in the same transaction, an
// INVENTORY_RECLASS journal dated today for the category's whole own-stock ledger value (Dr new / Cr old); posted
// history never changes, and stock postings of the category dated before the remap are refused afterwards.
// The database re-checks the account, the replaced account, the signature and the journal (0074).
import { Decimal } from 'decimal.js';
import type { InventoryAccountDto, MapInventoryAccountRequest } from '@albert/shared';
import { db, withTransaction } from '../../db/client';
import { AppError } from '../../core/errors';
import { companyToday } from '../../core/dates';
import { txContext, type AuthContext, type RequestMeta } from '../../core/auth/auth.service';
import { recordSignature, verifySignature } from '../../core/esign/esign.service';
import { userNames } from '../../core/access/access.service';
import { itemCategoryRefs } from '../masters/catalog.service';
import { ownStockValueByCategory, ownStockValueOfCategory } from '../../engines/inventory';
import { lockInventoryCategory, postInventoryReclass } from '../../engines/posting';
import * as repo from './inventory-accounts.repo';

export const INVENTORY_ACCOUNT_MAP_TABLE = 'fin.inventory_account_map';

export async function listInventoryAccounts(auth: AuthContext): Promise<InventoryAccountDto[]> {
  const categories = await itemCategoryRefs(db, auth.companyId);
  const rows = await repo.mapRows(db, auth.companyId);
  const names = await userNames(db, rows.map((r) => r.createdBy));
  const values = new Map((await ownStockValueByCategory(db, auth.companyId, companyToday())).map((r) => [r.categoryId, new Decimal(r.value).toFixed(2)]));
  return categories.map((c) => {
    const history = rows.filter((r) => r.itemCategoryId === c.id);
    const current = history[0];
    return {
      itemCategoryId: c.id,
      categoryCode: c.code,
      categoryName: c.name,
      categoryActive: c.isActive,
      accountId: current?.accountId ?? null,
      accountCode: current?.accountCode ?? null,
      accountName: current?.accountName ?? null,
      stockValue: values.get(c.id) ?? '0.00',
      history: history.map((r) => ({
        id: r.id,
        accountId: r.accountId,
        accountCode: r.accountCode,
        accountName: r.accountName,
        previousAccountCode: r.previousAccountCode,
        effectiveDate: r.effectiveDate,
        stockValue: r.stockValue,
        reclassEntryId: r.reclassEntryId,
        reclassDocNo: r.reclassDocNo,
        reason: r.reason,
        by: names.get(r.createdBy) ?? '',
        at: r.createdAt.toISOString(),
      })),
    };
  });
}

export async function mapInventoryAccount(auth: AuthContext, input: MapInventoryAccountRequest, meta: RequestMeta): Promise<InventoryAccountDto> {
  if (input.signature.meaning !== 'APPROVED') throw new AppError('VALIDATION_FAILED', 'Sign the inventory account change as APPROVED');
  const category = (await itemCategoryRefs(db, auth.companyId)).find((c) => c.id === input.itemCategoryId);
  if (!category) throw new AppError('VALIDATION_FAILED', 'Item category does not exist', { field: 'itemCategoryId' });
  const account = await repo.account(db, auth.companyId, input.accountId);
  if (!account) throw new AppError('VALIDATION_FAILED', 'Account does not exist', { field: 'accountId' });
  if (account.type !== 'ASSET' || !account.isPostable || !account.isActive) {
    throw new AppError('VALIDATION_FAILED', `Account ${account.code} is not an active postable asset account`, { field: 'accountId' });
  }
  const proof = await verifySignature(auth, input.signature, meta);
  const reason = input.signature.reason;
  await withTransaction(txContext(auth, `Inventory account of ${category.code}: ${reason}`), async (tx) => {
    await lockInventoryCategory(tx, category.id);
    const current = await repo.currentAccount(tx, auth.companyId, category.id);
    if (current && current.accountId === account.id) {
      throw new AppError('VALIDATION_FAILED', `${category.code} is already mapped to ${account.code}`, { field: 'accountId' });
    }
    const today = companyToday();
    const value = current ? await ownStockValueOfCategory(tx, auth.companyId, category.id) : '0.00';
    const mapId = await repo.insertMap(tx, {
      itemCategoryId: category.id,
      accountId: account.id,
      previousAccountId: current?.accountId ?? null,
      effectiveDate: current ? today : null,
      stockValue: value,
      reason,
    });
    await recordSignature(tx, proof, { table: INVENTORY_ACCOUNT_MAP_TABLE, id: mapId }, ['APPROVED']);
    if (current && !new Decimal(value).isZero()) {
      await postInventoryReclass(tx, auth, {
        mapId,
        itemCategoryId: category.id,
        fromAccountId: current.accountId,
        toAccountId: account.id,
        value,
        date: today,
        narration: `Inventory of ${category.code} moved from ${current.accountCode} to ${account.code}: ${reason}`.slice(0, 500),
      });
    }
  });
  const dto = (await listInventoryAccounts(auth)).find((c) => c.itemCategoryId === category.id);
  if (!dto) throw new AppError('NOT_FOUND', 'Item category not found');
  return dto;
}
