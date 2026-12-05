import {
  AddressType, CreateAddressRequest, CreateApprovedSourceRequest, CreateConversionRequest, CreateCustomerRequest,
  CreateItemRequest, CreateLocationRequest, CreatePriceListLineRequest, CreatePriceListRequest, CreateUomRequest,
  CreateVendorRequest, CreateWarehouseRequest, ItemType, PartyContactInput, StorageZone, type DataImportKind,
} from '@albert/shared';
import { z } from 'zod';
import type { AuthContext } from '../../core/auth/auth.service';
import type { Tx } from '../../db/client';
import { AppError } from '../../core/errors';
import { proposeSourceInTransaction } from './avl.service';
import * as catalog from './catalog.service';
import { writeContact } from './contacts.service';
import { createItem } from './items.service';
import * as parties from './parties.service';

type Cells = Record<string, unknown>;
export interface ImportSpec {
  columns: readonly string[];
  example: Cells;
  notes?: readonly string[];
  apply(tx: Tx, auth: AuthContext, row: Cells): Promise<unknown>;
}
const columns = (names: string) => names.split(' ');
const referenceId = z.string().regex(/^[1-9]\d{0,18}$/, 'Use an existing record ID');
const contactColumns = columns('partyId name designation phone email isPrimary');

function contact(kind: 'customers' | 'vendors'): ImportSpec {
  return {
    columns: contactColumns, example: { partyId: '1', name: 'Example contact', phone: '+92 300 0000000', isPrimary: true },
    notes: ['Use the customer or vendor record ID. Each row adds a contact. The primary flag replaces the existing primary contact.'],
    apply: (tx, auth, { partyId, ...row }) => writeContact(auth, kind, referenceId.parse(partyId), PartyContactInput.parse(row), undefined, tx),
  };
}

export const masterImports: Record<Exclude<DataImportKind, `OPENING_${string}`>, ImportSpec> = {
  ITEMS: {
    columns: columns('code name type categoryId baseUomId taxCodeId minStockQty shelfLifeDays shelfLifeMonths retestDays isControlled storageZone qcRequired isPrinted minTemperature maxTemperature minHumidity maxHumidity'),
    example: { code: 'EXAMPLE-ITEM', name: 'Example packaging', type: 'PM', categoryId: '1', baseUomId: '1', storageZone: 'AMBIENT', qcRequired: true },
    notes: [`Item types: ${ItemType.join(', ')}.`, `Storage zones: ${StorageZone.join(', ')}.`, 'The item starts in DRAFT and uses the usual activation process.'],
    apply: (tx, auth, row) => createItem(auth, CreateItemRequest.parse(row), tx),
  },
  UNITS: {
    columns: columns('code name'), example: { code: 'PCS', name: 'Pieces' },
    apply: (tx, auth, row) => catalog.createUom(auth, CreateUomRequest.parse(row), tx),
  },
  CONVERSIONS: {
    columns: columns('itemId fromUomId toUomId factor'), example: { fromUomId: '1', toUomId: '2', factor: '1000.000000' },
    notes: ['A blank item ID makes the conversion general. One from-unit equals factor × to-unit.'],
    apply: (tx, auth, row) => catalog.createConversion(auth, CreateConversionRequest.parse(row), tx),
  },
  WAREHOUSES: {
    columns: columns('code name address'), example: { code: 'EXAMPLE-WH', name: 'Example warehouse' },
    apply: (tx, auth, row) => catalog.createWarehouse(auth, CreateWarehouseRequest.parse(row), tx),
  },
  LOCATIONS: {
    columns: columns('warehouseId code name storageZone isReturnsArea minTemperature maxTemperature minHumidity maxHumidity'),
    example: { warehouseId: '1', code: 'A-01', name: 'Example bin', storageZone: 'AMBIENT', isReturnsArea: false },
    notes: [`Storage zones: ${StorageZone.join(', ')}. Temperature is °C, humidity is relative %. Enter both limits of a range.`],
    apply: (tx, auth, row) => catalog.createLocation(auth, CreateLocationRequest.parse(row), tx),
  },
  CUSTOMERS: {
    columns: columns('code name ntn cnic strn creditLimit paymentTermsDays isTollCustomer'),
    example: { code: 'EXAMPLE-CUST', name: 'Example customer', ntn: '1234567', paymentTermsDays: 30 },
    notes: ['Supply NTN or CNIC. The customer starts in DRAFT. Add repeatable contacts and addresses using their dedicated templates.'],
    apply: (tx, auth, row) => parties.createCustomer(auth, CreateCustomerRequest.parse(row), tx),
  },
  CUSTOMER_CONTACTS: contact('customers'),
  CUSTOMER_ADDRESSES: {
    columns: columns('customerId type line1 line2 city province isDefault'),
    example: { customerId: '1', type: AddressType[0], line1: 'Example address', city: 'Lahore', isDefault: true },
    notes: [`Address types: ${AddressType.join(', ')}.`],
    apply: (tx, auth, { customerId, ...row }) => parties.createAddress(auth, referenceId.parse(customerId), CreateAddressRequest.parse(row), tx),
  },
  VENDORS: {
    columns: columns('code name ntn cnic strn isForeign country currency bankName bankAccount paymentTermsDays whtTaxCodeId isFiler filerCheckedOn'),
    example: { code: 'EXAMPLE-VENDOR', name: 'Example vendor', ntn: '1234567', isForeign: false, country: 'PK', currency: 'PKR' },
    notes: ['A local vendor needs NTN or CNIC. WHT section is the ID of a withholding tax code. Enter filer status and check date together. The vendor starts in DRAFT.'],
    apply: (tx, auth, row) => parties.createVendor(auth, CreateVendorRequest.parse(row), tx),
  },
  VENDOR_CONTACTS: contact('vendors'),
  VENDOR_SOURCES: {
    columns: columns('vendorId itemId manufacturer manufacturingSite notes'),
    example: { vendorId: '1', itemId: '1', manufacturer: 'Example manufacturer', manufacturingSite: 'Example site' },
    notes: ['Imports create proposals in PENDING status. Attach evidence and obtain the normal QA approval before using the source.'],
    apply: (tx, auth, row) => proposeSourceInTransaction(tx, auth, CreateApprovedSourceRequest.parse(row)),
  },
  PRICE_LISTS: {
    columns: columns('code name customerId currency validFrom validTo'),
    example: { code: 'EXAMPLE-PRICES', name: 'Example list', currency: 'PKR', validFrom: '2027-01-01' },
    notes: ['A blank customer ID creates a general price list. Set a valid-from date on or after today and import its lines before submission.'],
    apply: (tx, auth, row) => catalog.createPriceList(auth, CreatePriceListRequest.parse(row), tx),
  },
  PRICE_LIST_LINES: {
    columns: columns('priceListId itemId uomId unitPrice'),
    example: { priceListId: '1', itemId: '1', uomId: '1', unitPrice: '10.000000' },
    notes: ['Use a draft price list ID. Standard MRP and unit validation apply.'],
    apply: (tx, auth, { priceListId, ...row }) => catalog.addPriceListLine(auth, referenceId.parse(priceListId), CreatePriceListLineRequest.parse(row), tx),
  },
};

const toggles = new Set(columns('isControlled qcRequired isPrinted isReturnsArea isTollCustomer isPrimary isDefault isForeign isFiler'));
const wholeNumbers = new Set(columns('shelfLifeDays shelfLifeMonths retestDays paymentTermsDays'));
export function masterCell(column: string, input: string | number | boolean): unknown {
  const value = String(input).trim();
  if (toggles.has(column)) {
    if (value.toLowerCase() === 'true') return true;
    if (value.toLowerCase() === 'false') return false;
    throw new AppError('VALIDATION_FAILED', `${column} must be TRUE or FALSE`);
  }
  if (wholeNumbers.has(column)) {
    if (!/^\d+$/.test(value)) throw new AppError('VALIDATION_FAILED', `${column} must be a whole number`);
    return Number(value);
  }
  return value;
}
