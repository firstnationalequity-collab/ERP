// Inventory control account per item category (/api/v1/fin/inventory-accounts; core enhancement 1, owner 03-12-2026;
// 0074). The Finance Manager (fin.inventory_account.map) maps each category, with an e-signature and a reason; a remap
// of a category that holds own stock posts an INVENTORY_RECLASS journal for its ledger value (old → new account).
import { z } from 'zod';
import { ESignRequest } from '../core/esign';

const id = z.string().regex(/^\d+$/, 'Invalid id');

export const MapInventoryAccountRequest = z
  .object({
    itemCategoryId: id,
    accountId: id,
    signature: ESignRequest,
  })
  .strict();
export type MapInventoryAccountRequest = z.infer<typeof MapInventoryAccountRequest>;

export interface InventoryAccountHistoryDto {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  previousAccountCode: string | null;
  effectiveDate: string | null;
  /** Own-stock value the reclassification moved (2 decimals). */
  stockValue: string;
  reclassEntryId: string | null;
  reclassDocNo: string | null;
  reason: string | null;
  by: string;
  at: string;
}

export interface InventoryAccountDto {
  itemCategoryId: string;
  categoryCode: string;
  categoryName: string;
  categoryActive: boolean;
  /** null = not mapped: stock of this category cannot be posted. */
  accountId: string | null;
  accountCode: string | null;
  accountName: string | null;
  /** Own-stock ledger value of the category today: what a remap would move. */
  stockValue: string;
  history: InventoryAccountHistoryDto[];
}
