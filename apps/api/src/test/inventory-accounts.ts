// Test fixture SQL (0074): create an item category already mapped to the default inventory account (the account of the
// seeded default INVENTORY posting rule, 1310), as the migration maps existing categories. Production categories are
// mapped by the Finance Manager (finance inventory-accounts.service); a test of the unmapped refusal creates its own.
export function mappedCategorySql(code: string, name: string): string {
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return `WITH c AS (INSERT INTO master.item_categories (code, name) VALUES (${q(code)}, ${q(name)}) RETURNING id, company_id),
    m AS (INSERT INTO fin.inventory_account_map (company_id, item_category_id, account_id)
      SELECT c.company_id, c.id, r.account_id FROM c
        JOIN LATERAL (SELECT p.account_id FROM fin.posting_rules p WHERE p.company_id = c.company_id
          AND p.account_role = 'INVENTORY' AND p.item_category_id IS NULL ORDER BY p.id LIMIT 1) r ON true)
    SELECT id FROM c`;
}
