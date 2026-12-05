import { z } from 'zod';
import type { PermissionKey } from '../../permissions';
import { WitnessSignRequest } from './esign';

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
  OPENING_CUSTOMER_INVOICES: { label: 'Opening customer invoices', permission: 'fin.opening.import' },
  OPENING_VENDOR_INVOICES: { label: 'Opening vendor invoices', permission: 'fin.opening.import' },
  OPENING_STOCK: { label: 'Opening stock by lot', permission: 'inv.opening.import' },
} as const satisfies Record<string, { label: string; permission: PermissionKey }>;
export const DataImportKind = z.nativeEnum(Object.fromEntries(
  Object.keys(importCatalog).map((key) => [key, key]),
) as { [K in keyof typeof importCatalog]: K });
export type DataImportKind = z.infer<typeof DataImportKind>;
const openingDate = z.string().date();
const openingAmount = z.string().regex(/^\d{1,16}(?:\.\d{1,2})?$/, 'Use PKR with up to two decimal places');
export const OpeningInvoiceRow = z.object({
  partyId: z.string().regex(/^[1-9]\d{0,18}$/, 'Use an existing record ID'),
  legacyInvoiceNo: z.string().trim().min(1).max(60),
  invoiceDate: openingDate,
  dueDate: openingDate,
  originalPkr: openingAmount,
  outstandingPkr: openingAmount,
}).strict();
export type OpeningInvoiceRow = z.infer<typeof OpeningInvoiceRow>;
export const OpeningLotStatuses = ['QUARANTINE', 'APPROVED', 'HOLD', 'RELEASED'] as const;
const openingId = z.string().regex(/^[1-9]\d{0,18}$/, 'Use an existing record ID');
export const OpeningStockRow = z.object({
  itemId: openingId, locationId: openingId, lotNo: z.string().trim().min(1).max(40),
  status: z.enum(OpeningLotStatuses), qty: z.string().regex(/^\d{1,14}(?:\.\d{1,4})?$/),
  unitCost: z.string().regex(/^\d{1,12}(?:\.\d{1,6})?$/),
  mfrBatchNo: z.string().trim().min(1).max(80).optional(), manufacturer: z.string().trim().min(1).max(200).optional(),
  mfgDate: openingDate.optional(), expiryDate: openingDate.optional(), retestDate: openingDate.optional(),
  assayPct: z.string().regex(/^\d{1,5}(?:\.\d{1,4})?$/).optional(), waterPct: z.string().regex(/^\d{1,2}(?:\.\d{1,4})?$/).optional(),
  evidenceId: openingId.optional(), ownerCustomerId: openingId.optional(),
}).strict();
export type OpeningStockRow = z.infer<typeof OpeningStockRow>;
export const OpeningStockAuthorization = z.object({
  finance: WitnessSignRequest, qc: WitnessSignRequest.optional(), qa: WitnessSignRequest.optional(),
}).strict();
export type OpeningStockAuthorization = z.infer<typeof OpeningStockAuthorization>;
export const importPermissions: PermissionKey[] = [...new Set<PermissionKey>(['core.settings.manage', ...Object.values(importCatalog).map((entry) => entry.permission)])];
export const MAX_IMPORT_BYTES = 500_000;
const file = {
  fileName: z.string().trim().min(6).max(200).regex(/^[^\x00-\x1f\\/]+\.xlsx$/i),
  file: z.string().min(1).max(Math.ceil(MAX_IMPORT_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
};
export const CheckImportRequest = z.object(file).strict();
export const RunImportRequest = z.object({ ...file, checkId: z.string().regex(/^[1-9]\d{0,18}$/), authorization: OpeningStockAuthorization.optional() }).strict();
export interface ImportRowError { row: number; code: string; message: string }
export interface ImportCheckDto { checkId: string | null; sha256: string; rowCount: number; errors: ImportRowError[] }
export interface ImportRunDto {
  id: string; kind: DataImportKind; sha256: string; rowCount: number; fileName: string; createdAt: string; createdBy: string; createdByName: string;
}
