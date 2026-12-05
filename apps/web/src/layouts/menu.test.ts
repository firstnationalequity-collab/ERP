import { describe, expect, it } from 'vitest';
import type { PermissionKey } from '@albert/shared';
import { selectedMenuPath, visibleMenu } from './menu';

const keys = (perms: PermissionKey[]) => visibleMenu(perms).map((m) => m.key);

describe('permission-driven sidebar', () => {
  it('shows a System Admin the admin pages but no finance pages', () => {
    expect(keys(['core.user.manage', 'core.role.manage', 'core.settings.manage', 'core.audit.view', 'core.approval.inbox'])).toEqual([
      'home',
      'inbox',
      'audit',
      'users',
      'roles',
      'approval-rules',
      'number-series',
      'settings',
      'data-import',
    ]);
  });

  it('shows the CEO (view keys only) the audit trail and fiscal periods, no admin pages', () => {
    expect(keys(['core.audit.view', 'fin.view', 'dash.ceo.view'])).toEqual([
      'home', 'vendor-invoices', 'vendor-payments', 'letters-of-credit', 'debit-notes', 'vendor-ledger', 'ap-ageing', // fin.view reads payables (M3 tasks 5, 5b)
      'sales-invoices', 'credit-notes', 'customer-receipts', 'fbr-submissions',
      'journals', 'accounts', 'inventory-accounts', 'fixed-assets', 'posting-rules', 'cost-centers', 'exchange-rates', 'cost-rates', 'bank-reconciliation', 'budgets', 'periods', 'audit',
    ]);
  });

  it('requires financial report access to show customer ledger and AR ageing', () => {
    expect(keys(['fin.view'])).not.toContain('customer-ledger');
    expect(keys(['fin.view'])).not.toContain('ar-ageing');
    expect(keys(['fin.report.view'])).toEqual(['home', 'customer-ledger', 'ar-ageing', 'fin-reports', 'finance-department-reports', 'inventory-accounts']);
  });

  it('shows purch.view holders requisitions, purchase orders and exchange rates, not journals', () => {
    const k = keys(['purch.view']);
    expect(k).toEqual(expect.arrayContaining(['requisitions', 'purchase-orders', 'grns', 'exchange-rates']));
    expect(k).not.toContain('journals');
    expect(keys(['master.view'])).not.toContain('purchase-orders');
  });

  it('shows master.view holders every master screen and the finance masters, but not journals (fin.view)', () => {
    const k = keys(['master.view']);
    expect(k).toContain('items');
    expect(k).toContain('avl');
    expect(k).toContain('formulas');
    expect(k).toContain('accounts');
    expect(k).not.toContain('journals');
    expect(k).not.toContain('users');
  });

  it('groups customers, price lists and the price lookup under Sales (M5 task 2)', () => {
    const sales = visibleMenu(['master.view']).filter((m) => m.group === 'Sales').map((m) => m.key);
    expect(sales).toEqual(['customers', 'price-lists', 'price-lookup']);
    expect(keys(['sales.view'])).toContain('price-lookup');
    expect(keys(['purch.view'])).not.toContain('price-lookup');
  });

  it('shows quotations to sales.view only (M5 task 3)', () => {
    expect(visibleMenu(['sales.view', 'master.view']).filter((m) => m.group === 'Sales').map((m) => m.key)).toEqual([
      'customers',
      'price-lists',
      'price-lookup',
      'quotations',
      'enquiries',
      'sales-orders',
      'sales-department-reports',
    ]);
    expect(keys(['master.view'])).not.toContain('quotations');
    expect(keys(['master.view'])).not.toContain('enquiries');
  });

  it('shows the credit-hold queue only to holders of sales.order.credit_override (M5 task 4)', () => {
    expect(keys(['sales.view', 'sales.order.credit_override'])).toEqual(expect.arrayContaining(['sales-orders', 'credit-hold']));
    expect(keys(['sales.view', 'sales.order.manage'])).not.toContain('credit-hold');
  });

  it('highlights the entry a nested page belongs to', () => {
    expect(selectedMenuPath('/master/items')).toBe('/master/items');
    expect(selectedMenuPath('/master/items/12')).toBe('/master/items');
    expect(selectedMenuPath('/admin/users')).toBe('/admin/users');
    expect(selectedMenuPath('/')).toBe('/');
    expect(selectedMenuPath('/fin/journals')).toBe('/fin/journals');
  });

  it('groups stock adjustments and cycle counts under Warehouse for inv.stock.view holders (core enhancement 4)', () => {
    expect(visibleMenu(['inv.stock.view']).filter((m) => m.group === 'Warehouse').map((m) => m.key)).toEqual(['stock-adjustments', 'cycle-counts']);
    expect(keys(['fin.view'])).not.toContain('stock-adjustments');
  });

  it('shows a user with no keys only Home', () => {
    expect(keys([])).toEqual(['home']);
  });
});
