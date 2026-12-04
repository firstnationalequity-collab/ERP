// Masters API (/api/v1/master/*): requests (Zod) and responses (DTOs). M2 task 3.
// Rules mirror apps/api/src/db/migrations/0008_masters.sql and 0009_party_guards.sql.
// Money and quantities travel as decimal strings, never JS numbers (rule 10).
import { z } from 'zod';
import {
  AddressType,
  ApprovedSourceStatus,
  AssayBasis,
  MaterialSupplier,
  FormulaStatus,
  ItemType,
  PriceListStatus,
  type ItemStatus,
  PartyStatus,
  StorageZone,
  TaxKind,
  WhtBase,
} from '../../enums';
import { ESignRequest, WitnessSignRequest } from '../core/esign';
import type { AttachmentDto } from '../core/attachments';

const id = z.string().regex(/^\d+$/, 'Invalid id');
const name = z.string().trim().min(1, 'Name is required').max(200);
const optText = (max: number) => z.string().trim().max(max).nullable().optional();
const reason = z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(500);

/** Non-negative decimal string with at most `intDigits` digits before and `scale` after the point. */
export const decimalString = (intDigits: number, scale: number, label = 'Value') =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^\\d{1,${intDigits}}(\\.\\d{1,${scale}})?$`), `${label}: up to ${intDigits} digits and ${scale} decimals`);
const positive = (s: z.ZodString, label: string) => s.refine((v) => /[1-9]/.test(v), `${label} must be above zero`);

/**
 * Unit price or unit cost: a rate NUMERIC(18,6), ≥ 0 (owner 2026-11-25: amounts 2 decimals, unit rates 6),
 * e.g. a printed label at 0.035 PKR.
 */
export const unitRate = (label: string) => decimalString(12, 6, label);

/** Money NUMERIC(18,2); quantity NUMERIC(18,4); rate NUMERIC(9,4); conversion factor NUMERIC(18,6). */
const money = (label: string) => decimalString(16, 2, label);
const qty = (label: string) => positive(decimalString(14, 4, label), label);
const factor = positive(decimalString(12, 6, 'Factor'), 'Factor');
/** 0–100 with up to 4 decimals, checked on the text (no floats). */
const percentRate = z
  .string()
  .trim()
  .regex(/^(100(\.0{1,4})?|\d{1,2}(\.\d{1,4})?)$/, 'Rate: 0 to 100 with up to 4 decimals');

const code = (re: RegExp, max: number) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .max(max)
    .regex(re, 'Code: capital letters, digits and - _ only, starting with a letter or digit');
const code20 = code(/^[A-Z0-9][A-Z0-9_-]*$/, 20);
const code30 = code(/^[A-Z0-9][A-Z0-9_-]*$/, 30);
const ntn = z.string().trim().regex(/^[0-9]{7}-?[0-9]?$/, 'NTN: 7 digits, optional check digit (1234567-8)');
const cnic = z.string().trim().regex(/^[0-9]{5}-?[0-9]{7}-?[0-9]$/, 'CNIC: 13 digits (12345-1234567-1)');
const strn = z.string().trim().toUpperCase().regex(/^[0-9A-Z-]{5,20}$/, 'STRN: 5–20 letters, digits or -');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD');
const days = z.number().int().positive().max(36500);
const termsDays = z.number().int().min(0).max(365);

/** Body of activate / deactivate actions on masters. A reason is required to deactivate. */
export const MasterActionRequest = z.object({ reason: reason.optional() }).strict();
export type MasterActionRequest = z.infer<typeof MasterActionRequest>;
export const DeactivateRequest = z.object({ reason }).strict();
export type DeactivateRequest = z.infer<typeof DeactivateRequest>;

export const MasterListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  search: z.string().trim().max(100).optional(),
  /** active | inactive | all (default all). For customers/vendors/AVL/formulas use `status`. */
  active: z.enum(['active', 'inactive', 'all']).default('all'),
  status: z.string().trim().max(30).optional(),
  type: z.enum(ItemType).optional(),
  /** Filters by parent: warehouseId (locations), productId (formulas), vendorId / itemId (AVL), customerId. */
  warehouseId: id.optional(),
  productId: id.optional(),
  vendorId: id.optional(),
  itemId: id.optional(),
  customerId: id.optional(),
});
export type MasterListQuery = z.infer<typeof MasterListQuery>;

interface Stamped {
  id: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

// ---------------------------------------------------------------- tax codes (fin.master.manage)

/**
 * WITHHOLDING codes (owner 2026-11-26, 0032): `rate` is the filer (ATL) rate and `nonFilerRate` the rate for a payee not
 * on the ATL; `whtBase` says whether the tax is deducted on the gross including or excluding sales tax. WHT is posted
 * only once Finance has confirmed the rates (isPlaceholder false, which needs the non-filer rate) and the base
 * (whtBaseConfirmed). Sales tax codes carry none of these.
 */
const whtFields = {
  nonFilerRate: percentRate.nullable().optional(),
  whtBase: z.enum(WhtBase).optional(),
  whtBaseConfirmed: z.boolean().optional(),
};
export const CreateTaxCodeRequest = z
  .object({ code: code30, name, kind: z.enum(TaxKind), rate: percentRate, isPlaceholder: z.boolean().default(false), ...whtFields })
  .strict();
export type CreateTaxCodeRequest = z.infer<typeof CreateTaxCodeRequest>;
export const UpdateTaxCodeRequest = z
  .object({ name: name.optional(), rate: percentRate.optional(), isPlaceholder: z.boolean().optional(), ...whtFields })
  .strict();
export type UpdateTaxCodeRequest = z.infer<typeof UpdateTaxCodeRequest>;
export interface TaxCodeDto extends Stamped {
  code: string;
  name: string;
  kind: TaxKind;
  /** WITHHOLDING: the filer (ATL) rate. */
  rate: string;
  isPlaceholder: boolean;
  isActive: boolean;
  /** WITHHOLDING only (owner 2026-11-26): rate for a payee not on the ATL, the base and whether Finance confirmed it. */
  nonFilerRate: string | null;
  whtBase: WhtBase | null;
  whtBaseConfirmed: boolean;
}

// ---------------------------------------------------------------- UoM, categories, items, conversions (master.item.manage)

export const CreateUomRequest = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9]{1,10}$/, 'UoM code: 1–10 letters or digits'), name }).strict();
export type CreateUomRequest = z.infer<typeof CreateUomRequest>;
export const UpdateNameRequest = z.object({ name }).strict();
export type UpdateNameRequest = z.infer<typeof UpdateNameRequest>;
export interface UomDto extends Stamped {
  code: string;
  name: string;
  isActive: boolean;
}

export const CreateCategoryRequest = z.object({ code: code30, name }).strict();
export type CreateCategoryRequest = z.infer<typeof CreateCategoryRequest>;
export interface CategoryDto extends Stamped {
  code: string;
  name: string;
  isActive: boolean;
}

const temperature = z.string().regex(/^-?\d{1,4}(\.\d{1,2})?$/).refine((value) => Number(value) >= -273.15 && Number(value) <= 1000).nullable().optional();
const humidity = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/).refine((value) => Number(value) <= 100).nullable().optional();
const storageRangeFields = {
  minTemperature: temperature, maxTemperature: temperature, minHumidity: humidity, maxHumidity: humidity,
};
export interface StorageRanges {
  minTemperature: string | null;
  maxTemperature: string | null;
  minHumidity: string | null;
  maxHumidity: string | null;
}
export const StorageRangeKeys = ['minTemperature', 'maxTemperature', 'minHumidity', 'maxHumidity'] as const;
export function validStorageRanges(values: Partial<StorageRanges>): boolean {
  const ordered = (min: string | null | undefined, max: string | null | undefined) =>
    min == null ? max == null : max != null && Number(min) <= Number(max);
  return ordered(values.minTemperature, values.maxTemperature) && ordered(values.minHumidity, values.maxHumidity);
}
const itemFields = {
  ...storageRangeFields,
  name,
  categoryId: id,
  taxCodeId: id.nullable().optional(),
  minStockQty: decimalString(14, 4, 'Minimum stock').nullable().optional(),
  shelfLifeDays: days.nullable().optional(),
  /** FG items only (owner 2026-12-01; 0058): whole months; FG expiry = last day of (mfg month + months − 1). */
  shelfLifeMonths: z.number().int().min(1).max(120).nullable().optional(),
  retestDays: days.nullable().optional(),
  isControlled: z.boolean().optional(),
  /** PM items only (owner 2026-12-04, PRD-06; 0093): printed packaging (labels, cartons, leaflets), reconciled per batch. */
  isPrinted: z.boolean().optional(),
  storageZone: z.enum(StorageZone).optional(),
  /** Default by type (qcRequiredDefault). After DRAFT a change needs a QA countersign (owner 2026-11-25; 0028). */
  qcRequired: z.boolean().optional(),
};
const retestWithinShelfLife = (v: { shelfLifeDays?: number | null; retestDays?: number | null }) =>
  v.retestDays == null || v.shelfLifeDays == null || v.retestDays <= v.shelfLifeDays;
/** Code, type and base UoM are fixed once created (stock and documents depend on them). */
export const CreateItemRequest = z
  .object({ code: code(/^[A-Z0-9][A-Z0-9_./-]*$/, 40), type: z.enum(ItemType), baseUomId: id, ...itemFields })
  .strict()
  .refine(validStorageRanges, 'Give both limits of each storage range, with the minimum at or below the maximum')
  .refine(retestWithinShelfLife, { message: 'Retest period cannot exceed shelf life', path: ['retestDays'] })
  .refine((v) => v.shelfLifeMonths == null || v.type === 'FG', { message: 'Shelf life in months is for FG items', path: ['shelfLifeMonths'] })
  .refine((v) => v.shelfLifeDays == null || v.type !== 'FG', { message: "An FG item's shelf life is in months", path: ['shelfLifeDays'] })
  .refine((v) => !v.isPrinted || v.type === 'PM', { message: 'Only packaging material (PM) is printed', path: ['isPrinted'] });
export type CreateItemRequest = z.infer<typeof CreateItemRequest>;
/**
 * Fields of a GMP item whose change after DRAFT needs a countersign by a holder of master.item.approve who is
 * not the editor (owner decision 18-11-2026; DB guard 0011). Name, category and tax code stay free.
 */
export const GmpItemSensitiveFields = [
  'shelfLifeDays', 'shelfLifeMonths', 'retestDays', 'storageZone', 'isControlled', 'isPrinted', ...StorageRangeKeys,
] as const;
/** Owner 2026-11-25 (answer 4): qc_required of ANY item type, after DRAFT, needs the same QA countersign (0028). */
export const QcItemSensitiveFields = ['qcRequired'] as const;
export const UpdateItemRequest = z
  .object({ ...itemFields, name: name.optional(), categoryId: id.optional(), countersign: WitnessSignRequest.optional() })
  .strict();
export type UpdateItemRequest = z.infer<typeof UpdateItemRequest>;
export interface ItemDto extends Stamped, StorageRanges {
  code: string;
  name: string;
  type: ItemType;
  categoryId: string;
  baseUomId: string;
  taxCodeId: string | null;
  minStockQty: string | null;
  shelfLifeDays: number | null;
  /** FG items only (0058). */
  shelfLifeMonths: number | null;
  retestDays: number | null;
  isControlled: boolean;
  /** PM only: printed packaging, reconciled per batch (0093). */
  isPrinted: boolean;
  storageZone: StorageZone;
  /** False: GRN lots are created APPROVED, no QC sample request (owner 2026-11-25). */
  qcRequired: boolean;
  status: ItemStatus;
  /** True only when status is ACTIVE (generated column). */
  isActive: boolean;
}

/** 1 from-UoM = factor × to-UoM; itemId null = applies to every item. Never edited: deactivate and add a new one. */
export const CreateConversionRequest = z
  .object({ itemId: id.nullable().optional(), fromUomId: id, toUomId: id, factor })
  .strict()
  .refine((v) => v.fromUomId !== v.toUomId, { message: 'From and to UoM must differ', path: ['toUomId'] });
export type CreateConversionRequest = z.infer<typeof CreateConversionRequest>;
export interface ConversionDto extends Stamped {
  itemId: string | null;
  fromUomId: string;
  toUomId: string;
  factor: string;
  isActive: boolean;
}

// ---------------------------------------------------------------- warehouses and locations (master.location.manage)

export const CreateWarehouseRequest = z.object({ code: code20, name, address: optText(500) }).strict();
export type CreateWarehouseRequest = z.infer<typeof CreateWarehouseRequest>;
export const UpdateWarehouseRequest = z.object({ name: name.optional(), address: optText(500) }).strict();
export type UpdateWarehouseRequest = z.infer<typeof UpdateWarehouseRequest>;
export interface WarehouseDto extends Stamped {
  code: string;
  name: string;
  address: string | null;
  isActive: boolean;
}

// ---------------------------------------------------------------- production lines (master.production_line.manage; 0056)

export const CreateProductionLineRequest = z.object({ code: code20, name, notes: optText(500) }).strict();
export type CreateProductionLineRequest = z.infer<typeof CreateProductionLineRequest>;
export const UpdateProductionLineRequest = z.object({ name: name.optional(), notes: optText(500) }).strict();
export type UpdateProductionLineRequest = z.infer<typeof UpdateProductionLineRequest>;
export interface ProductionLineDto extends Stamped {
  code: string;
  name: string;
  notes: string | null;
  isActive: boolean;
}

export const CreateLocationRequest = z
  .object({ warehouseId: id, code: code(/^[A-Z0-9][A-Z0-9_./-]*$/, 30), name, storageZone: z.enum(StorageZone).default('AMBIENT'), isReturnsArea: z.boolean().default(false), ...storageRangeFields })
  .strict().refine(validStorageRanges, 'Give both limits of each storage range, with the minimum at or below the maximum');
export type CreateLocationRequest = z.infer<typeof CreateLocationRequest>;
export const UpdateLocationRequest = z
  .object({ name: name.optional(), storageZone: z.enum(StorageZone).optional(), isReturnsArea: z.boolean().optional(), ...storageRangeFields })
  .strict();
export type UpdateLocationRequest = z.infer<typeof UpdateLocationRequest>;
export interface LocationDto extends Stamped, StorageRanges {
  warehouseId: string;
  code: string;
  name: string;
  storageZone: StorageZone;
  /** Customer returns are received only into a returns area (owner 2026-11-18, Q9; 0017). */
  isReturnsArea: boolean;
  isActive: boolean;
}

// ---------------------------------------------------------------- customers and vendors

/**
 * Fields whose change on an ACTIVE/INACTIVE record needs a countersign by a holder of the approve key
 * who is not the editor (decision 18-11-2026; DB guard 0009). DRAFT edits need none.
 */
export const CustomerSensitiveFields = ['ntn', 'cnic', 'strn', 'creditLimit', 'isTollCustomer'] as const;
/** 0031 (owner 2026-11-25 extra): the WHT section and the filer flag are sensitive; the checked-on date is not. */
export const VendorSensitiveFields = ['ntn', 'cnic', 'strn', 'isForeign', 'country', 'currency', 'bankName', 'bankAccount', 'whtTaxCodeId', 'isFiler'] as const;

const customerFields = {
  name,
  ntn: ntn.nullable().optional(),
  cnic: cnic.nullable().optional(),
  strn: strn.nullable().optional(),
  creditLimit: money('Credit limit').optional(),
  paymentTermsDays: termsDays.optional(),
  isTollCustomer: z.boolean().optional(),
};
export const CreateCustomerRequest = z
  .object({ code: code20, ...customerFields })
  .strict()
  .refine((v) => !!v.ntn || !!v.cnic, { message: 'NTN or CNIC is required', path: ['ntn'] });
export type CreateCustomerRequest = z.infer<typeof CreateCustomerRequest>;
export const UpdateCustomerRequest = z
  .object({ ...customerFields, name: name.optional(), countersign: WitnessSignRequest.optional() })
  .strict();
export type UpdateCustomerRequest = z.infer<typeof UpdateCustomerRequest>;
export interface CustomerDto extends Stamped {
  code: string;
  name: string;
  ntn: string | null;
  cnic: string | null;
  strn: string | null;
  creditLimit: string;
  paymentTermsDays: number;
  isTollCustomer: boolean;
  status: PartyStatus;
}

const addressFields = {
  type: z.enum(AddressType),
  line1: z.string().trim().min(1, 'Address line 1 is required').max(200),
  line2: optText(200),
  city: z.string().trim().min(1, 'City is required').max(100),
  province: optText(100),
  isDefault: z.boolean().default(false),
};
export const CreateAddressRequest = z.object(addressFields).strict();
export type CreateAddressRequest = z.infer<typeof CreateAddressRequest>;
export const UpdateAddressRequest = z
  .object({ ...addressFields, type: addressFields.type.optional(), line1: addressFields.line1.optional(), city: addressFields.city.optional(), isDefault: z.boolean().optional() })
  .strict();
export type UpdateAddressRequest = z.infer<typeof UpdateAddressRequest>;
export interface AddressDto extends Stamped {
  customerId: string;
  type: AddressType;
  line1: string;
  line2: string | null;
  city: string;
  province: string | null;
  isDefault: boolean;
  isActive: boolean;
}

const vendorFields = {
  name,
  ntn: ntn.nullable().optional(),
  cnic: cnic.nullable().optional(),
  strn: strn.nullable().optional(),
  isForeign: z.boolean().optional(),
  country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Country: 2-letter ISO code').optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code').optional(),
  bankName: optText(100),
  bankAccount: optText(50),
  paymentTermsDays: termsDays.optional(),
  /** WHT section: a WITHHOLDING tax code (0031). Null = no WHT deducted. */
  whtTaxCodeId: id.nullable().optional(),
  /** On the FBR Active Taxpayers List (ATL), and the day it was checked (both or neither). */
  isFiler: z.boolean().nullable().optional(),
  filerCheckedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date: YYYY-MM-DD').nullable().optional(),
};
export const CreateVendorRequest = z
  .object({ code: code20, ...vendorFields })
  .strict()
  .refine((v) => v.isForeign === true || !!v.ntn || !!v.cnic, { message: 'NTN or CNIC is required for a local vendor', path: ['ntn'] })
  .refine((v) => v.isForeign !== true || (v.country !== undefined && v.country !== 'PK'), {
    message: 'A foreign vendor needs its country (not PK)',
    path: ['country'],
  });
export type CreateVendorRequest = z.infer<typeof CreateVendorRequest>;
export const UpdateVendorRequest = z
  .object({ ...vendorFields, name: name.optional(), countersign: WitnessSignRequest.optional() })
  .strict();
export type UpdateVendorRequest = z.infer<typeof UpdateVendorRequest>;
export interface VendorDto extends Stamped {
  code: string;
  name: string;
  ntn: string | null;
  cnic: string | null;
  strn: string | null;
  isForeign: boolean;
  country: string;
  currency: string;
  bankName: string | null;
  bankAccount: string | null;
  paymentTermsDays: number;
  whtTaxCodeId: string | null;
  isFiler: boolean | null;
  filerCheckedOn: string | null;
  status: PartyStatus;
}

// ---------------------------------------------------------------- approved sources (AVL)

/** Purchase Officer proposes; the AVL approval (QA Manager e-signature) decides. Attach evidence before QA signs. */
export const CreateApprovedSourceRequest = z
  .object({
    vendorId: id,
    itemId: id,
    manufacturer: z.string().trim().min(1, 'Manufacturer is required').max(200),
    manufacturingSite: z.string().trim().min(1, 'Manufacturing site is required').max(300),
    notes: optText(1000),
  })
  .strict();
export type CreateApprovedSourceRequest = z.infer<typeof CreateApprovedSourceRequest>;
/** QA Manager blocks an approved source: e-signature with meaning REJECTED and a reason. */
export const BlockSourceRequest = z.object({ signature: ESignRequest }).strict();
export type BlockSourceRequest = z.infer<typeof BlockSourceRequest>;
export interface ApprovedSourceDto extends Stamped {
  vendorId: string;
  vendorCode: string;
  vendorName: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  manufacturer: string;
  manufacturingSite: string;
  notes: string | null;
  status: ApprovedSourceStatus;
  /** The open or last AVL approval, if any. */
  approvalId: string | null;
  attachments?: AttachmentDto[];
}

// ---------------------------------------------------------------- products (master.product.manage)

/** Changing these needs a countersign by a holder of qa.product.countersign who is not the editor. */
export const ProductRegulatedFields = ['registrationNo', 'artworkVersion', 'qualityAgreementSignedOn'] as const;
const productFields = {
  customerId: id.nullable().optional(),
  registrationNo: optText(50),
  hsCode: z.string().trim().regex(/^\d{4}\.\d{4}$/).nullable().optional(),
  fbrUom: optText(100),
  artworkVersion: optText(50),
  qualityAgreementSignedOn: date.nullable().optional(),
  countersign: WitnessSignRequest.optional(),
};
export const CreateProductRequest = z.object({ itemId: id, ...productFields }).strict();
export type CreateProductRequest = z.infer<typeof CreateProductRequest>;
export const UpdateProductRequest = z.object(productFields).strict();
export type UpdateProductRequest = z.infer<typeof UpdateProductRequest>;
export interface ProductDto extends Stamped {
  itemId: string;
  itemCode: string;
  itemName: string;
  customerId: string | null;
  registrationNo: string | null;
  hsCode: string | null;
  fbrUom: string | null;
  artworkVersion: string | null;
  qualityAgreementSignedOn: string | null;
  isActive: boolean;
  /** The MRP in effect today (0045), or null when none is recorded (Regulatory to fill). */
  mrp?: ProductMrpDto | null;
}

// ---------------------------------------------------------------- product MRP (0045; master.product.manage + QA countersign)

/**
 * The DRAP-notified MRP (PKR, per pack = uomId) of a product from a day. Insert-only history; every record needs a
 * countersign by a holder of qa.product.countersign (subject: product, pack, amount, day). Today or later, except a
 * product's first MRP. Several on one day: the last recorded wins.
 */
export const RecordProductMrpRequest = z
  .object({
    uomId: id,
    mrp: positive(money('MRP'), 'MRP'),
    effectiveFrom: date,
    notificationRef: z.string().trim().min(1, 'Give the DRAP notification / SRO reference').max(100),
    reason,
    countersign: WitnessSignRequest.optional(),
  })
  .strict();
export type RecordProductMrpRequest = z.infer<typeof RecordProductMrpRequest>;
export interface ProductMrpDto {
  id: string;
  productId: string;
  uomId: string;
  mrp: string;
  effectiveFrom: string;
  notificationRef: string;
  reason: string;
  countersignEsignId: string;
  createdBy: string;
  createdAt: string;
}
/** A price already approved or waiting that is above the new MRP on some of its days (it is refused from then on). */
export interface PriceAboveMrpDto {
  priceListId: string;
  priceListCode: string;
  priceListStatus: PriceListStatus;
  lineId: string;
  uomId: string;
  unitPrice: string;
  mrpCeiling: string;
}
export interface RecordProductMrpResult {
  mrp: ProductMrpDto;
  pricesAbove: PriceAboveMrpDto[];
}

// ---------------------------------------------------------------- master formulas

export const FormulaLineInput = z
  .object({
    itemId: id,
    qtyPerBatch: qty('Quantity per batch'),
    uomId: id,
    isApi: z.boolean().default(false),
    isFiller: z.boolean().default(false),
    assayBasis: z.enum(AssayBasis).nullable().optional(),
    /** Toll products only, required there (owner 2026-12-01): CUSTOMER = the toll customer's lots; ALBERT = Albert's lots. */
    suppliedBy: z.enum(MaterialSupplier).nullable().optional(),
  })
  .strict()
  .refine((l) => !(l.isApi && l.isFiller), { message: 'A line cannot be both API and filler', path: ['isFiller'] })
  .refine((l) => l.isApi === (l.assayBasis != null), { message: 'API lines need an assay basis; other lines none', path: ['assayBasis'] });
export type FormulaLineInput = z.infer<typeof FormulaLineInput>;

/** Yield % (0057): > 0, up to 200, 4 decimals; both ends or neither. A batch is released only with a range. */
/** Compares two non-negative decimal strings of up to 3 + 4 digits, on the text (no floats). */
const compareYield = (a: string, b: string) => {
  const key = (v: string) => {
    const [i = '', f = ''] = v.trim().split('.');
    return i.padStart(3, '0') + f.padEnd(4, '0');
  };
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
};
const yieldPct = (label: string) => positive(decimalString(3, 4, label), label).refine((v) => compareYield(v, '200') <= 0, `${label}: at most 200`);
const yieldRange = { yieldMinPct: yieldPct('Lowest yield %').nullable().optional(), yieldMaxPct: yieldPct('Highest yield %').nullable().optional() };
const yieldRangeOk = (v: { yieldMinPct?: string | null; yieldMaxPct?: string | null }) =>
  (v.yieldMinPct == null) === (v.yieldMaxPct == null) && (v.yieldMinPct == null || v.yieldMaxPct == null || compareYield(v.yieldMinPct, v.yieldMaxPct) <= 0);

/** New version for a product. Without lines/batch data, the latest version's are copied. */
export const CreateFormulaRequest = z
  .object({
    productId: id,
    batchSize: qty('Batch size').optional(),
    batchUomId: id.optional(),
    notes: optText(1000),
    ...yieldRange,
  })
  .strict()
  .refine(yieldRangeOk, { message: 'Yield range: the lowest is at most the highest', path: ['yieldMaxPct'] });
export type CreateFormulaRequest = z.infer<typeof CreateFormulaRequest>;
export const UpdateFormulaRequest = z
  .object({ batchSize: qty('Batch size').optional(), batchUomId: id.optional(), notes: optText(1000), ...yieldRange })
  .strict()
  .refine(yieldRangeOk, { message: 'Yield range: the lowest is at most the highest', path: ['yieldMaxPct'] });
export type UpdateFormulaRequest = z.infer<typeof UpdateFormulaRequest>;
export const SetFormulaLinesRequest = z.object({ lines: z.array(FormulaLineInput).max(200) }).strict();
export type SetFormulaLinesRequest = z.infer<typeof SetFormulaLinesRequest>;

/** Routing of a formula version (0056): stages 1..n in the order given; signed in that order on every batch. */
const ipcLimit = z
  .string()
  .trim()
  .regex(/^-?\d{1,14}(\.\d{1,4})?$/, 'Limit: a number with up to 4 decimals');
/** An exact comparison key for a number with up to 4 decimals (no floats). */
export const scaled4 = (v: string): bigint => {
  const neg = v.startsWith('-');
  const [i = '0', f = ''] = v.replace('-', '').split('.');
  const n = BigInt(`${i}${f.padEnd(4, '0')}`);
  return neg ? -n : n;
};
/** One in-process control check of a stage: numeric limits, inclusive (0092). */
export const IpcCheckInput = z
  .object({
    name: z.string().trim().min(2, 'IPC check: at least 2 characters').max(100),
    unit: z.string().trim().min(1).max(20).nullable().optional(),
    lowerLimit: ipcLimit.nullable().optional(),
    upperLimit: ipcLimit.nullable().optional(),
  })
  .strict()
  .refine((c) => c.lowerLimit != null || c.upperLimit != null, 'IPC check: give a lower or an upper limit')
  .refine((c) => c.lowerLimit == null || c.upperLimit == null || scaled4(c.lowerLimit) <= scaled4(c.upperLimit), 'IPC check: the lower limit is above the upper');
export type IpcCheckInput = z.infer<typeof IpcCheckInput>;
export interface IpcCheckDto {
  id: string;
  seq: number;
  name: string;
  unit: string | null;
  lowerLimit: string | null;
  upperLimit: string | null;
}

export const FormulaStageInput = z
  .object({
    name: z.string().trim().min(2, 'Stage name: at least 2 characters').max(100),
    instructions: optText(2000),
    /** A line clearance verified by IPQA before the stage (default yes). */
    lineClearanceRequired: z.boolean().default(true),
    /** IPC notes must be entered when the stage is signed. */
    ipcRequired: z.boolean().default(false),
    /** IPC checks with numeric limits (owner 2026-12-04, PRD-05; 0092): a result for each is entered at sign-off. */
    ipcChecks: z.array(IpcCheckInput).max(20).default([]),
  })
  .strict();
export type FormulaStageInput = z.infer<typeof FormulaStageInput>;
export const SetFormulaStagesRequest = z.object({ stages: z.array(FormulaStageInput).max(50) }).strict();
export type SetFormulaStagesRequest = z.infer<typeof SetFormulaStagesRequest>;
export interface FormulaStageDto {
  id: string;
  stageNo: number;
  name: string;
  instructions: string | null;
  lineClearanceRequired: boolean;
  ipcRequired: boolean;
  ipcChecks: IpcCheckDto[];
}

export interface FormulaLineDto {
  id: string;
  lineNo: number;
  itemId: string;
  itemCode: string;
  itemName: string;
  qtyPerBatch: string;
  uomId: string;
  isApi: boolean;
  isFiller: boolean;
  assayBasis: AssayBasis | null;
  suppliedBy: MaterialSupplier | null;
}
export interface FormulaDto extends Stamped {
  productId: string;
  productItemCode: string;
  productItemName: string;
  /** The product's toll customer: every line then says who supplies it. */
  productCustomerId: string | null;
  version: number;
  batchSize: string;
  batchUomId: string;
  notes: string | null;
  /** Yield range of the product's output (0057); null until set. */
  yieldMinPct: string | null;
  yieldMaxPct: string | null;
  status: FormulaStatus;
  approvalId: string | null;
  lines?: FormulaLineDto[];
  stages?: FormulaStageDto[];
}

// ---------------------------------------------------------------- price lists (master.price.manage)

const priceListFields = {
  name,
  customerId: id.nullable().optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code').optional(),
  validFrom: date,
  validTo: date.nullable().optional(),
};
const validRange = (v: { validFrom?: string; validTo?: string | null }) => !v.validFrom || !v.validTo || v.validTo >= v.validFrom;
export const CreatePriceListRequest = z
  .object({ code: code30, ...priceListFields })
  .strict()
  .refine(validRange, { message: 'Valid-to cannot be before valid-from', path: ['validTo'] });
export type CreatePriceListRequest = z.infer<typeof CreatePriceListRequest>;
export const UpdatePriceListRequest = z
  .object({ ...priceListFields, name: name.optional(), validFrom: date.optional() })
  .strict()
  .refine(validRange, { message: 'Valid-to cannot be before valid-from', path: ['validTo'] });
export type UpdatePriceListRequest = z.infer<typeof UpdatePriceListRequest>;
export interface PriceListDto extends Stamped {
  code: string;
  name: string;
  customerId: string | null;
  currency: string;
  validFrom: string;
  validTo: string | null;
  isActive: boolean;
  /** 0045: DRAFT → PENDING_APPROVAL → ACTIVE (approved, locked). Only ACTIVE lists price anything. */
  status: PriceListStatus;
  submittedBy: string | null;
  /** The list this copy replaces when approved ("New prices"). */
  supersedesId: string | null;
  approvalId?: string | null;
  lines?: PriceListLineDto[];
}

export const CreatePriceListLineRequest = z.object({ itemId: id, uomId: id, unitPrice: unitRate('Unit price') }).strict();
export type CreatePriceListLineRequest = z.infer<typeof CreatePriceListLineRequest>;
export const UpdatePriceListLineRequest = z.object({ unitPrice: unitRate('Unit price') }).strict();
export type UpdatePriceListLineRequest = z.infer<typeof UpdatePriceListLineRequest>;
export interface PriceListLineDto extends Stamped {
  priceListId: string;
  itemId: string;
  uomId: string;
  unitPrice: string;
  isActive: boolean;
  /** PKR lists: the lowest MRP on the list's days in this unit (null = none recorded or not PKR). */
  mrpCeiling?: string | null;
  /** MRP_MISSING: no MRP recorded for the product (warn, not block); MRP_UNIT_NOT_CONVERTIBLE: no conversion to the MRP's unit. */
  mrpWarning?: MrpWarning | null;
}
export type MrpWarning = 'MRP_MISSING' | 'MRP_UNIT_NOT_CONVERTIBLE';

/**
 * New prices for an ACTIVE list (0044, 0045): a DRAFT copy from `validFrom` (today or later) with its active lines.
 * When the copy is approved, this list ends the day before `validFrom`; until then it keeps pricing.
 */
export const SupersedePriceListRequest = z.object({ code: code30, name, validFrom: date }).strict();
export type SupersedePriceListRequest = z.infer<typeof SupersedePriceListRequest>;

/** Price on a day: the customer's own list first, then the general list (0044). `on` defaults to today. */
export const PriceLookupQuery = z
  .object({
    customerId: id.optional(),
    itemId: id,
    uomId: id,
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Currency: 3-letter ISO code').default('PKR'),
    on: date.optional(),
  })
  .strict();
export type PriceLookupQuery = z.infer<typeof PriceLookupQuery>;
export interface PriceLookupDto {
  on: string;
  itemId: string;
  uomId: string;
  currency: string;
  unitPrice: string;
  /** CUSTOMER: the customer's own list; GENERAL: the list for all customers. */
  source: 'CUSTOMER' | 'GENERAL';
  priceListId: string;
  priceListCode: string;
  priceListLineId: string;
  validFrom: string;
  validTo: string | null;
  /** PKR: the MRP in effect that day in this unit; null = none recorded (mrpWarning MRP_MISSING) or not PKR. */
  mrp: string | null;
  mrpWarning: MrpWarning | null;
}
