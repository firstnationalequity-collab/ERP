// Masters repository: queries only (no business rules). Tables in schema `master` (0008_masters.sql).
import { and, asc, count, desc, eq, gte, ilike, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { Queryable, Tx } from '../../db/client';
import {
  approvedSources,
  customerAddresses,
  customers,
  itemCategories,
  items,
  locations,
  masterFormulaLines,
  masterFormulaStages,
  formulaStageIpcChecks,
  masterFormulas,
  priceListLines,
  priceLists,
  productMrps,
  productionLines,
  products,
  taxCodes,
  uomConversions,
  uoms,
  vendors,
  warehouses,
} from '../../db/schema/masters';

export type TaxCodeRow = typeof taxCodes.$inferSelect;
export type UomRow = typeof uoms.$inferSelect;
export type CategoryRow = typeof itemCategories.$inferSelect;
export type ItemRow = typeof items.$inferSelect;
export type ConversionRow = typeof uomConversions.$inferSelect;
export type WarehouseRow = typeof warehouses.$inferSelect;
export type LocationRow = typeof locations.$inferSelect;
export type CustomerRow = typeof customers.$inferSelect;
export type AddressRow = typeof customerAddresses.$inferSelect;
export type VendorRow = typeof vendors.$inferSelect;
export type SourceRow = typeof approvedSources.$inferSelect;
export type ProductRow = typeof products.$inferSelect;
export type FormulaRow = typeof masterFormulas.$inferSelect;
export type FormulaLineRow = typeof masterFormulaLines.$inferSelect;
export type FormulaStageRow = typeof masterFormulaStages.$inferSelect;
export type IpcCheckRow = typeof formulaStageIpcChecks.$inferSelect;
export type ProductionLineRow = typeof productionLines.$inferSelect;
export type PriceListRow = typeof priceLists.$inferSelect;
export type PriceListLineRow = typeof priceListLines.$inferSelect;
export type ProductMrpRow = typeof productMrps.$inferSelect;

// Generic list helpers live in db/list.ts (shared by every module); re-exported for the masters services.
export { countWhere, likePattern, listWhere, type Paging } from '../../db/list';
import type { Paging } from '../../db/list';
import { likePattern as like } from '../../db/list';

/** Product list search: registration no., or the FG item's code or name. */
export function productSearch(search: string): SQL {
  const p = like(search);
  return sql`(${products.registrationNo} ILIKE ${p} OR ${products.itemId} IN (SELECT i.id FROM master.items i WHERE i.code ILIKE ${p} OR i.name ILIKE ${p}))`;
}

/** Formula list search: the product's item code or name. */
export function formulaSearch(search: string): SQL {
  const p = like(search);
  return sql`${masterFormulas.productId} IN (SELECT pr.id FROM master.products pr JOIN master.items i ON i.id = pr.item_id WHERE i.code ILIKE ${p} OR i.name ILIKE ${p})`;
}

function tableSql(entity: string): SQL {
  const [schema, table] = entity.split('.') as [string, string];
  return sql`${sql.identifier(schema)}.${sql.identifier(table)}`;
}

/** Lock a master row and read its is_active (undefined = not found in this company). */
export async function lockActiveFlag(tx: Tx, entity: string, companyId: string, id: string): Promise<boolean | undefined> {
  const res = await tx.execute<{ is_active: boolean }>(
    sql`SELECT is_active FROM ${tableSql(entity)} WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`,
  );
  return res.rows[0]?.is_active;
}

export async function setActiveFlag(tx: Tx, entity: string, id: string, active: boolean): Promise<void> {
  await tx.execute(sql`UPDATE ${tableSql(entity)} SET is_active = ${active} WHERE id = ${id}`);
}

/** is_active (or status = 'ACTIVE' for customers/vendors) of a referenced row; undefined = not found. */
export async function referenceState(q: Queryable, entity: string, companyId: string, id: string): Promise<boolean | undefined> {
  const activeExpr = entity === 'master.customers' || entity === 'master.vendors' ? sql`status = 'ACTIVE'` : sql`is_active`;
  const res = await q.execute<{ ok: boolean }>(
    sql`SELECT ${activeExpr} AS ok FROM ${tableSql(entity)} WHERE id = ${id} AND company_id = ${companyId}`,
  );
  return res.rows[0]?.ok;
}

// ---------------------------------------------------------------- tax codes

export async function listTaxCodes(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(taxCodes).where(where).orderBy(asc(taxCodes.code)).limit(p.limit).offset(p.offset);
}
export async function findTaxCode(q: Queryable, companyId: string, id: string): Promise<TaxCodeRow | undefined> {
  const [row] = await q.select().from(taxCodes).where(and(eq(taxCodes.companyId, companyId), eq(taxCodes.id, id)));
  return row;
}
export async function insertTaxCode(tx: Tx, v: typeof taxCodes.$inferInsert): Promise<TaxCodeRow> {
  const [row] = await tx.insert(taxCodes).values(v).returning();
  if (!row) throw new Error('tax code insert returned no row');
  return row;
}
export async function updateTaxCode(tx: Tx, id: string, v: Partial<typeof taxCodes.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(taxCodes).set(v).where(eq(taxCodes.id, id));
}

// ---------------------------------------------------------------- UoM

export async function listUoms(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(uoms).where(where).orderBy(asc(uoms.code)).limit(p.limit).offset(p.offset);
}
export async function findUom(q: Queryable, companyId: string, id: string): Promise<UomRow | undefined> {
  const [row] = await q.select().from(uoms).where(and(eq(uoms.companyId, companyId), eq(uoms.id, id)));
  return row;
}
export async function insertUom(tx: Tx, v: typeof uoms.$inferInsert): Promise<UomRow> {
  const [row] = await tx.insert(uoms).values(v).returning();
  if (!row) throw new Error('uom insert returned no row');
  return row;
}
export async function updateUom(tx: Tx, id: string, v: Partial<typeof uoms.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(uoms).set(v).where(eq(uoms.id, id));
}

// ---------------------------------------------------------------- categories

export async function listCategories(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(itemCategories).where(where).orderBy(asc(itemCategories.code)).limit(p.limit).offset(p.offset);
}
export async function allCategories(q: Queryable, companyId: string) {
  return q
    .select({ id: itemCategories.id, code: itemCategories.code, name: itemCategories.name, isActive: itemCategories.isActive })
    .from(itemCategories)
    .where(eq(itemCategories.companyId, companyId))
    .orderBy(itemCategories.code);
}
export async function findCategory(q: Queryable, companyId: string, id: string): Promise<CategoryRow | undefined> {
  const [row] = await q.select().from(itemCategories).where(and(eq(itemCategories.companyId, companyId), eq(itemCategories.id, id)));
  return row;
}
export async function insertCategory(tx: Tx, v: typeof itemCategories.$inferInsert): Promise<CategoryRow> {
  const [row] = await tx.insert(itemCategories).values(v).returning();
  if (!row) throw new Error('category insert returned no row');
  return row;
}
export async function updateCategory(tx: Tx, id: string, v: Partial<typeof itemCategories.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(itemCategories).set(v).where(eq(itemCategories.id, id));
}

// ---------------------------------------------------------------- items

export async function listItems(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(items).where(where).orderBy(asc(items.code)).limit(p.limit).offset(p.offset);
}
export async function findItem(q: Queryable, companyId: string, id: string, lock = false): Promise<ItemRow | undefined> {
  const base = q.select().from(items).where(and(eq(items.companyId, companyId), eq(items.id, id)));
  const [row] = lock ? await base.for('update') : await base;
  return row;
}
export async function itemsByIds(q: Queryable, companyId: string, ids: string[]): Promise<ItemRow[]> {
  if (ids.length === 0) return [];
  return q.select().from(items).where(and(eq(items.companyId, companyId), inArray(items.id, ids)));
}
export async function insertItem(tx: Tx, v: typeof items.$inferInsert): Promise<ItemRow> {
  const [row] = await tx.insert(items).values(v).returning();
  if (!row) throw new Error('item insert returned no row');
  return row;
}
export async function updateItem(tx: Tx, id: string, v: Partial<typeof items.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(items).set(v).where(eq(items.id, id));
}

// ---------------------------------------------------------------- conversions

export async function listConversions(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(uomConversions).where(where).orderBy(asc(uomConversions.id)).limit(p.limit).offset(p.offset);
}
export async function findConversion(q: Queryable, companyId: string, id: string): Promise<ConversionRow | undefined> {
  const [row] = await q.select().from(uomConversions).where(and(eq(uomConversions.companyId, companyId), eq(uomConversions.id, id)));
  return row;
}
export async function insertConversion(tx: Tx, v: typeof uomConversions.$inferInsert): Promise<ConversionRow> {
  const [row] = await tx.insert(uomConversions).values(v).returning();
  if (!row) throw new Error('conversion insert returned no row');
  return row;
}

// ---------------------------------------------------------------- warehouses and locations

export async function listWarehouses(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(warehouses).where(where).orderBy(asc(warehouses.code)).limit(p.limit).offset(p.offset);
}
export async function findWarehouse(q: Queryable, companyId: string, id: string): Promise<WarehouseRow | undefined> {
  const [row] = await q.select().from(warehouses).where(and(eq(warehouses.companyId, companyId), eq(warehouses.id, id)));
  return row;
}
export async function insertWarehouse(tx: Tx, v: typeof warehouses.$inferInsert): Promise<WarehouseRow> {
  const [row] = await tx.insert(warehouses).values(v).returning();
  if (!row) throw new Error('warehouse insert returned no row');
  return row;
}
export async function updateWarehouse(tx: Tx, id: string, v: Partial<typeof warehouses.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(warehouses).set(v).where(eq(warehouses.id, id));
}

// ---------------------------------------------------------------- production lines (0056)

export async function listProductionLines(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(productionLines).where(where).orderBy(asc(productionLines.code)).limit(p.limit).offset(p.offset);
}
export async function findProductionLine(q: Queryable, companyId: string, id: string): Promise<ProductionLineRow | undefined> {
  const [row] = await q.select().from(productionLines).where(and(eq(productionLines.companyId, companyId), eq(productionLines.id, id)));
  return row;
}
export async function insertProductionLine(tx: Tx, v: typeof productionLines.$inferInsert): Promise<ProductionLineRow> {
  const [row] = await tx.insert(productionLines).values(v).returning();
  return row!;
}
export async function updateProductionLine(tx: Tx, id: string, v: Partial<typeof productionLines.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(productionLines).set(v).where(eq(productionLines.id, id));
}

export async function listLocations(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(locations).where(where).orderBy(asc(locations.warehouseId), asc(locations.code)).limit(p.limit).offset(p.offset);
}
export async function findLocation(q: Queryable, companyId: string, id: string): Promise<LocationRow | undefined> {
  const [row] = await q.select().from(locations).where(and(eq(locations.companyId, companyId), eq(locations.id, id)));
  return row;
}
export async function insertLocation(tx: Tx, v: typeof locations.$inferInsert): Promise<LocationRow> {
  const [row] = await tx.insert(locations).values(v).returning();
  if (!row) throw new Error('location insert returned no row');
  return row;
}
export async function updateLocation(tx: Tx, id: string, v: Partial<typeof locations.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(locations).set(v).where(eq(locations.id, id));
}

// ---------------------------------------------------------------- customers, addresses, vendors

export async function listCustomers(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(customers).where(where).orderBy(asc(customers.code)).limit(p.limit).offset(p.offset);
}
export async function findCustomer(q: Queryable, companyId: string, id: string, lock = false): Promise<CustomerRow | undefined> {
  const base = q.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, id)));
  const [row] = lock ? await base.for('update') : await base;
  return row;
}
export async function insertCustomer(tx: Tx, v: typeof customers.$inferInsert): Promise<CustomerRow> {
  const [row] = await tx.insert(customers).values(v).returning();
  if (!row) throw new Error('customer insert returned no row');
  return row;
}
export async function updateCustomer(tx: Tx, id: string, v: Partial<typeof customers.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(customers).set(v).where(eq(customers.id, id));
}

export async function listAddresses(q: Queryable, companyId: string, customerId: string): Promise<AddressRow[]> {
  return q
    .select()
    .from(customerAddresses)
    .where(and(eq(customerAddresses.companyId, companyId), eq(customerAddresses.customerId, customerId)))
    .orderBy(asc(customerAddresses.type), asc(customerAddresses.id));
}
export async function findAddress(q: Queryable, companyId: string, id: string, lock = false): Promise<AddressRow | undefined> {
  const base = q.select().from(customerAddresses).where(and(eq(customerAddresses.companyId, companyId), eq(customerAddresses.id, id)));
  const [row] = lock ? await base.for('update') : await base;
  return row;
}
export async function insertAddress(tx: Tx, v: typeof customerAddresses.$inferInsert): Promise<AddressRow> {
  const [row] = await tx.insert(customerAddresses).values(v).returning();
  if (!row) throw new Error('address insert returned no row');
  return row;
}
export async function updateAddress(tx: Tx, id: string, v: Partial<typeof customerAddresses.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(customerAddresses).set(v).where(eq(customerAddresses.id, id));
}
/** Clear the default flag of the other active addresses of the same type. */
export async function clearDefaultAddress(tx: Tx, customerId: string, type: string, exceptId?: string): Promise<void> {
  await tx
    .update(customerAddresses)
    .set({ isDefault: false })
    .where(
      and(
        eq(customerAddresses.customerId, customerId),
        sql`${customerAddresses.type} = ${type}`,
        eq(customerAddresses.isDefault, true),
        exceptId ? sql`${customerAddresses.id} <> ${exceptId}` : undefined,
      ),
    );
}

export async function listVendors(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(vendors).where(where).orderBy(asc(vendors.code)).limit(p.limit).offset(p.offset);
}
export async function findVendor(q: Queryable, companyId: string, id: string, lock = false): Promise<VendorRow | undefined> {
  const base = q.select().from(vendors).where(and(eq(vendors.companyId, companyId), eq(vendors.id, id)));
  const [row] = lock ? await base.for('update') : await base;
  return row;
}
export async function insertVendor(tx: Tx, v: typeof vendors.$inferInsert): Promise<VendorRow> {
  const [row] = await tx.insert(vendors).values(v).returning();
  if (!row) throw new Error('vendor insert returned no row');
  return row;
}
export async function updateVendor(tx: Tx, id: string, v: Partial<typeof vendors.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(vendors).set(v).where(eq(vendors.id, id));
}

// ---------------------------------------------------------------- approved sources

const sourceSelect = {
  s: approvedSources,
  vendorCode: vendors.code,
  vendorName: vendors.name,
  itemCode: items.code,
  itemName: items.name,
};
export type SourceListRow = { s: SourceRow; vendorCode: string; vendorName: string; itemCode: string; itemName: string };

export async function listSources(q: Queryable, where: SQL | undefined, p: Paging): Promise<SourceListRow[]> {
  return q
    .select(sourceSelect)
    .from(approvedSources)
    .innerJoin(vendors, eq(vendors.id, approvedSources.vendorId))
    .innerJoin(items, eq(items.id, approvedSources.itemId))
    .where(where)
    .orderBy(asc(items.code), asc(vendors.code), desc(approvedSources.id))
    .limit(p.limit)
    .offset(p.offset);
}
export async function findSource(q: Queryable, companyId: string, id: string): Promise<SourceListRow | undefined> {
  const [row] = await q
    .select(sourceSelect)
    .from(approvedSources)
    .innerJoin(vendors, eq(vendors.id, approvedSources.vendorId))
    .innerJoin(items, eq(items.id, approvedSources.itemId))
    .where(and(eq(approvedSources.companyId, companyId), eq(approvedSources.id, id)));
  return row;
}
export async function lockSource(tx: Tx, companyId: string, id: string): Promise<SourceRow | undefined> {
  const [row] = await tx
    .select()
    .from(approvedSources)
    .where(and(eq(approvedSources.companyId, companyId), eq(approvedSources.id, id)))
    .for('update');
  return row;
}
export async function insertSource(tx: Tx, v: typeof approvedSources.$inferInsert): Promise<SourceRow> {
  const [row] = await tx.insert(approvedSources).values(v).returning();
  if (!row) throw new Error('approved source insert returned no row');
  return row;
}

// ---------------------------------------------------------------- products

const productSelect = { p: products, itemCode: items.code, itemName: items.name };
export type ProductListRow = { p: ProductRow; itemCode: string; itemName: string };

export async function listProducts(q: Queryable, where: SQL | undefined, p: Paging): Promise<ProductListRow[]> {
  return q
    .select(productSelect)
    .from(products)
    .innerJoin(items, eq(items.id, products.itemId))
    .where(where)
    .orderBy(asc(items.code))
    .limit(p.limit)
    .offset(p.offset);
}
export async function findProduct(q: Queryable, companyId: string, id: string, lock = false): Promise<ProductListRow | undefined> {
  // Lock the product row alone (FOR UPDATE OF a schema-qualified table is not valid SQL), then read with the item.
  if (lock) await q.select({ id: products.id }).from(products).where(and(eq(products.companyId, companyId), eq(products.id, id))).for('update');
  const [row] = await q
    .select(productSelect)
    .from(products)
    .innerJoin(items, eq(items.id, products.itemId))
    .where(and(eq(products.companyId, companyId), eq(products.id, id)));
  return row;
}
export async function insertProduct(tx: Tx, v: typeof products.$inferInsert): Promise<ProductRow> {
  const [row] = await tx.insert(products).values(v).returning();
  if (!row) throw new Error('product insert returned no row');
  return row;
}
export async function updateProduct(tx: Tx, id: string, v: Partial<typeof products.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(products).set(v).where(eq(products.id, id));
}

// ---------------------------------------------------------------- formulas

const formulaSelect = { f: masterFormulas, itemCode: items.code, itemName: items.name, productCustomerId: products.customerId };
export type FormulaListRow = { f: FormulaRow; itemCode: string; itemName: string; productCustomerId: string | null };

export async function listFormulas(q: Queryable, where: SQL | undefined, p: Paging): Promise<FormulaListRow[]> {
  return q
    .select(formulaSelect)
    .from(masterFormulas)
    .innerJoin(products, eq(products.id, masterFormulas.productId))
    .innerJoin(items, eq(items.id, products.itemId))
    .where(where)
    .orderBy(asc(items.code), desc(masterFormulas.version))
    .limit(p.limit)
    .offset(p.offset);
}
export async function findFormula(q: Queryable, companyId: string, id: string): Promise<FormulaListRow | undefined> {
  const [row] = await q
    .select(formulaSelect)
    .from(masterFormulas)
    .innerJoin(products, eq(products.id, masterFormulas.productId))
    .innerJoin(items, eq(items.id, products.itemId))
    .where(and(eq(masterFormulas.companyId, companyId), eq(masterFormulas.id, id)));
  return row;
}
export async function lockFormula(tx: Tx, companyId: string, id: string): Promise<FormulaRow | undefined> {
  const [row] = await tx
    .select()
    .from(masterFormulas)
    .where(and(eq(masterFormulas.companyId, companyId), eq(masterFormulas.id, id)))
    .for('update');
  return row;
}
/** All versions of a product, newest first, locked (serialises version creation and approval). */
export async function lockFormulasOfProduct(tx: Tx, productId: string): Promise<FormulaRow[]> {
  return tx
    .select()
    .from(masterFormulas)
    .where(eq(masterFormulas.productId, productId))
    .orderBy(desc(masterFormulas.version))
    .for('update');
}
export async function insertFormula(tx: Tx, v: typeof masterFormulas.$inferInsert): Promise<FormulaRow> {
  const [row] = await tx.insert(masterFormulas).values(v).returning();
  if (!row) throw new Error('formula insert returned no row');
  return row;
}
export async function updateFormula(tx: Tx, id: string, v: Partial<typeof masterFormulas.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(masterFormulas).set(v).where(eq(masterFormulas.id, id));
}
export async function formulaLines(q: Queryable, formulaId: string) {
  return q
    .select({ l: masterFormulaLines, itemCode: items.code, itemName: items.name })
    .from(masterFormulaLines)
    .innerJoin(items, eq(items.id, masterFormulaLines.itemId))
    .where(eq(masterFormulaLines.formulaId, formulaId))
    .orderBy(asc(masterFormulaLines.lineNo));
}
export async function deleteFormulaLines(tx: Tx, formulaId: string): Promise<void> {
  await tx.delete(masterFormulaLines).where(eq(masterFormulaLines.formulaId, formulaId));
}
export async function insertFormulaLines(tx: Tx, rows: (typeof masterFormulaLines.$inferInsert)[]): Promise<void> {
  if (rows.length > 0) await tx.insert(masterFormulaLines).values(rows);
}
export async function formulaStages(q: Queryable, formulaId: string): Promise<FormulaStageRow[]> {
  return q.select().from(masterFormulaStages).where(eq(masterFormulaStages.formulaId, formulaId)).orderBy(asc(masterFormulaStages.stageNo));
}
export async function deleteFormulaStages(tx: Tx, formulaId: string): Promise<void> {
  await tx.delete(masterFormulaStages).where(eq(masterFormulaStages.formulaId, formulaId));
}
/** Inserts stages and returns their ids by stage number. */
export async function insertFormulaStages(tx: Tx, rows: (typeof masterFormulaStages.$inferInsert)[]): Promise<{ id: string; stageNo: number }[]> {
  if (rows.length === 0) return [];
  return tx.insert(masterFormulaStages).values(rows).returning({ id: masterFormulaStages.id, stageNo: masterFormulaStages.stageNo });
}
/** IPC checks of a formula's stages (0092), in stage then seq order. */
export async function formulaIpcChecks(q: Queryable, formulaId: string): Promise<IpcCheckRow[]> {
  return q
    .select()
    .from(formulaStageIpcChecks)
    .where(eq(formulaStageIpcChecks.formulaId, formulaId))
    .orderBy(asc(formulaStageIpcChecks.formulaStageId), asc(formulaStageIpcChecks.seq));
}
/** IPC checks of one formula stage (0092), in seq order. */
export async function stageIpcChecks(q: Queryable, formulaStageIds: string[]): Promise<IpcCheckRow[]> {
  if (formulaStageIds.length === 0) return [];
  return q
    .select()
    .from(formulaStageIpcChecks)
    .where(inArray(formulaStageIpcChecks.formulaStageId, formulaStageIds))
    .orderBy(asc(formulaStageIpcChecks.formulaStageId), asc(formulaStageIpcChecks.seq));
}
export async function insertIpcChecks(tx: Tx, rows: (typeof formulaStageIpcChecks.$inferInsert)[]): Promise<void> {
  if (rows.length > 0) await tx.insert(formulaStageIpcChecks).values(rows);
}

// ---------------------------------------------------------------- price lists

export async function listPriceLists(q: Queryable, where: SQL | undefined, p: Paging) {
  return q.select().from(priceLists).where(where).orderBy(asc(priceLists.code)).limit(p.limit).offset(p.offset);
}
export async function findPriceList(q: Queryable, companyId: string, id: string): Promise<PriceListRow | undefined> {
  const [row] = await q.select().from(priceLists).where(and(eq(priceLists.companyId, companyId), eq(priceLists.id, id)));
  return row;
}
export async function insertPriceList(tx: Tx, v: typeof priceLists.$inferInsert): Promise<PriceListRow> {
  const [row] = await tx.insert(priceLists).values(v).returning();
  if (!row) throw new Error('price list insert returned no row');
  return row;
}
export async function updatePriceList(tx: Tx, id: string, v: Partial<typeof priceLists.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(priceLists).set(v).where(eq(priceLists.id, id));
}
export async function priceListLinesOf(q: Queryable, priceListId: string): Promise<PriceListLineRow[]> {
  return q.select().from(priceListLines).where(eq(priceListLines.priceListId, priceListId)).orderBy(asc(priceListLines.id));
}
export async function findPriceListLine(q: Queryable, companyId: string, id: string): Promise<PriceListLineRow | undefined> {
  const [row] = await q.select().from(priceListLines).where(and(eq(priceListLines.companyId, companyId), eq(priceListLines.id, id)));
  return row;
}
export async function insertPriceListLine(tx: Tx, v: typeof priceListLines.$inferInsert): Promise<PriceListLineRow> {
  const [row] = await tx.insert(priceListLines).values(v).returning();
  if (!row) throw new Error('price list line insert returned no row');
  return row;
}
export async function lockPriceList(tx: Tx, companyId: string, id: string): Promise<PriceListRow | undefined> {
  const [row] = await tx
    .select()
    .from(priceLists)
    .where(and(eq(priceLists.companyId, companyId), eq(priceLists.id, id)))
    .for('update');
  return row;
}
/** An active list (other than `excludeId`) for the same customer (null = general) and currency sharing a day with [from, to]. */
export async function findOverlappingPriceList(
  q: Queryable,
  companyId: string,
  v: { customerId: string | null; currency: string; validFrom: string; validTo: string | null; excludeId?: string; alsoExcludeId?: string | null },
): Promise<PriceListRow | undefined> {
  const [row] = await q
    .select()
    .from(priceLists)
    .where(
      and(
        eq(priceLists.companyId, companyId),
        eq(priceLists.isActive, true),
        eq(priceLists.status, 'ACTIVE'),
        v.customerId === null ? isNull(priceLists.customerId) : eq(priceLists.customerId, v.customerId),
        eq(priceLists.currency, v.currency),
        v.excludeId ? ne(priceLists.id, v.excludeId) : undefined,
        v.alsoExcludeId ? ne(priceLists.id, v.alsoExcludeId) : undefined,
        v.validTo === null ? undefined : lte(priceLists.validFrom, v.validTo),
        or(isNull(priceLists.validTo), gte(priceLists.validTo, v.validFrom)),
      ),
    )
    .orderBy(asc(priceLists.validFrom))
    .limit(1);
  return row;
}
/**
 * The active price on `on`: the customer's own list first, then the general list. 0044 allows at most one active
 * list per customer / currency / day, so each side has at most one row.
 */
export async function priceOn(
  q: Queryable,
  companyId: string,
  v: { customerId: string | null; itemId: string; uomId: string; currency: string; on: string },
) {
  const [row] = await q
    .select({
      unitPrice: priceListLines.unitPrice,
      lineId: priceListLines.id,
      priceListId: priceLists.id,
      priceListCode: priceLists.code,
      customerId: priceLists.customerId,
      validFrom: priceLists.validFrom,
      validTo: priceLists.validTo,
    })
    .from(priceListLines)
    .innerJoin(priceLists, eq(priceLists.id, priceListLines.priceListId))
    .where(
      and(
        eq(priceLists.companyId, companyId),
        eq(priceLists.isActive, true),
        eq(priceLists.status, 'ACTIVE'),
        eq(priceListLines.isActive, true),
        eq(priceListLines.itemId, v.itemId),
        eq(priceListLines.uomId, v.uomId),
        eq(priceLists.currency, v.currency),
        lte(priceLists.validFrom, v.on),
        or(isNull(priceLists.validTo), gte(priceLists.validTo, v.on)),
        v.customerId === null ? isNull(priceLists.customerId) : or(isNull(priceLists.customerId), eq(priceLists.customerId, v.customerId)),
      ),
    )
    .orderBy(sql`${priceLists.customerId} IS NULL`)
    .limit(1);
  return row;
}
export async function updatePriceListLine(tx: Tx, id: string, v: Partial<typeof priceListLines.$inferInsert>): Promise<void> {
  if (Object.keys(v).length > 0) await tx.update(priceListLines).set(v).where(eq(priceListLines.id, id));
}

// ---------------------------------------------------------------- product MRP (0045)

/**
 * master.mrp_ceiling_checked: the lowest MRP in effect on a day of [from, to] in this unit (null = none recorded);
 * convertible false when an MRP's unit has no conversion to this unit.
 */
export async function mrpCeiling(
  q: Queryable,
  v: { itemId: string; uomId: string; from: string; to: string | null },
): Promise<{ ceiling: string | null; convertible: boolean }> {
  const res = await q.execute<{ ceiling: string | null; convertible: boolean }>(
    sql`SELECT ceiling::text AS ceiling, convertible FROM master.mrp_ceiling_checked(${v.itemId}::bigint, ${v.uomId}::bigint, ${v.from}::date, ${v.to}::date)`,
  );
  const row = res.rows[0];
  return { ceiling: row?.ceiling ?? null, convertible: row?.convertible ?? true };
}
export async function insertProductMrp(tx: Tx, v: typeof productMrps.$inferInsert): Promise<ProductMrpRow> {
  const [row] = await tx.insert(productMrps).values(v).returning();
  if (!row) throw new Error('product MRP insert returned no row');
  return row;
}
export async function productHasMrp(q: Queryable, productId: string): Promise<boolean> {
  const [row] = await q.select({ id: productMrps.id }).from(productMrps).where(eq(productMrps.productId, productId)).limit(1);
  return row !== undefined;
}
/** Newest first (effective day, then recording order). */
export async function productMrpsOf(q: Queryable, productId: string): Promise<ProductMrpRow[]> {
  return q.select().from(productMrps).where(eq(productMrps.productId, productId)).orderBy(desc(productMrps.effectiveFrom), desc(productMrps.id));
}
/** The MRP in effect on `on` for each product: the latest day on or before it; on the same day, the last recorded. */
export async function mrpsInEffect(q: Queryable, productIds: string[], on: string): Promise<ProductMrpRow[]> {
  if (productIds.length === 0) return [];
  return q
    .selectDistinctOn([productMrps.productId])
    .from(productMrps)
    .where(and(inArray(productMrps.productId, productIds), lte(productMrps.effectiveFrom, on)))
    .orderBy(productMrps.productId, desc(productMrps.effectiveFrom), desc(productMrps.id));
}
/**
 * Lines of submitted or approved PKR lists for this item that price a day from `from` on, whose price is above the
 * MRP ceiling of those days.
 */
export async function pricesAboveMrp(q: Queryable, companyId: string, itemId: string, from: string) {
  const res = await q.execute<{
    price_list_id: string;
    code: string;
    status: string;
    line_id: string;
    uom_id: string;
    unit_price: string;
    ceiling: string;
  }>(sql`
    SELECT x.price_list_id, x.code, x.status, x.line_id, x.uom_id, x.unit_price, x.ceiling FROM (
      SELECT pl.id::text AS price_list_id, pl.code, pl.status, l.id::text AS line_id, l.uom_id::text AS uom_id,
             l.unit_price::text AS unit_price, l.unit_price AS price_n,
             (master.mrp_ceiling_checked(l.item_id, l.uom_id, GREATEST(pl.valid_from, ${from}::date), pl.valid_to)).ceiling AS ceiling_n,
             (master.mrp_ceiling_checked(l.item_id, l.uom_id, GREATEST(pl.valid_from, ${from}::date), pl.valid_to)).ceiling::text AS ceiling
        FROM master.price_list_lines l
        JOIN master.price_lists pl ON pl.id = l.price_list_id
       WHERE pl.company_id = ${companyId} AND l.item_id = ${itemId} AND l.is_active AND pl.is_active
         AND pl.currency = 'PKR' AND pl.status IN ('PENDING_APPROVAL', 'ACTIVE')
         AND (pl.valid_to IS NULL OR pl.valid_to >= ${from}::date)
    ) x
    WHERE x.ceiling_n IS NOT NULL AND x.price_n > x.ceiling_n
    ORDER BY x.code, x.line_id`);
  return res.rows;
}
