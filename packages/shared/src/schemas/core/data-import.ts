import { z } from 'zod';
import type { PermissionKey } from '../../permissions';

export const importCatalog = {
  ITEMS: { label: 'Items', permission: 'master.item.manage' },
  UNITS: { label: 'Units of measure', permission: 'master.item.manage' },
  CONVERSIONS: { label: 'Unit conversions', permission: 'master.item.manage' },
  WAREHOUSES: { label: 'Warehouses', permission: 'master.location.manage' },
  LOCATIONS: { label: 'Locations', permission: 'master.location.manage' },
  CUSTOMERS: { label: 'Customers', permission: 'master.customer.manage' },
  CUSTOMER_CONTACTS: { label: 'Customer contacts', permission: 'master.customer.manage' },
  CUSTOMER_ADDRESSES: { label: 'Customer addresses', permission: 'master.customer.manage' },
  VENDORS: { label: 'Vendors', permission: 'master.vendor.manage' },
  VENDOR_CONTACTS: { label: 'Vendor contacts', permission: 'master.vendor.manage' },
  VENDOR_SOURCES: { label: 'Approved vendor source proposals', permission: 'master.vendor.manage' },
  PRICE_LISTS: { label: 'Price lists', permission: 'master.price.manage' },
  PRICE_LIST_LINES: { label: 'Price list lines', permission: 'master.price.manage' },
} as const satisfies Record<string, { label: string; permission: PermissionKey }>;
export const DataImportKind = z.nativeEnum(Object.fromEntries(
  Object.keys(importCatalog).map((key) => [key, key]),
) as { [K in keyof typeof importCatalog]: K });
export type DataImportKind = z.infer<typeof DataImportKind>;
export const importPermissions: PermissionKey[] = [...new Set<PermissionKey>(['core.settings.manage', ...Object.values(importCatalog).map((entry) => entry.permission)])];
export const MAX_IMPORT_BYTES = 500_000;
const file = {
  fileName: z.string().trim().min(6).max(200).regex(/^[^\x00-\x1f\\/]+\.xlsx$/i),
  file: z.string().min(1).max(Math.ceil(MAX_IMPORT_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
};
export const CheckImportRequest = z.object(file).strict();
export const RunImportRequest = z.object({ ...file, checkId: z.string().regex(/^[1-9]\d{0,18}$/) }).strict();
export interface ImportRowError { row: number; code: string; message: string }
export interface ImportCheckDto { checkId: string | null; sha256: string; rowCount: number; errors: ImportRowError[] }
export interface ImportRunDto {
  id: string; kind: DataImportKind; sha256: string; rowCount: number; fileName: string; createdAt: string; createdBy: string; createdByName: string;
}
