// "Every screen loads" (owner 05-12): each role of docs/roles.md signs in as its demo user and calls every GET
// list / report endpoint of the API. The endpoint list is the real route table (test/route-table.ts): every GET
// route without a path parameter that checks a permission key. A role holding the route's key must get 200; a role
// without it must get 403 FORBIDDEN. Anything else (500 from a broken query, 400 from a screen that cannot load
// without input, 404) fails the test, so a broken screen cannot reach main.
//
// The database holds the development demo data (pnpm db:seed:demo-data: items, vendors, POs, approvals...), so the
// lists run their queries over real rows, not only empty tables.
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { databaseUrl } from '../config/env';
import { pool } from '../db/client';
import { demoUsername } from '../db/seed/dev';
import { runDemoDataSeed } from '../db/seed/demo-data';
import { ROLE_SEEDS } from '../db/seed/roles';
import { allowedFor, routeTable, type RouteEntry } from '../test/route-table';

const DEMO = 'Demo-Password-2026';
const app = createApp();

/** Demo-data records the screens below are opened on (resolved after the demo seed). */
interface DemoRefs {
  poId: string;
  poDocNo: string;
  vendorId: string;
  customerId: string;
  fgItemId: string;
  fgUomId: string;
  materialItemId: string;
  /** A DRAFT controlled API made by this test (the demo data has no controlled item). */
  controlledItemId: string;
  locationId: string;
  bankAccountId: string;
}

const call = (query: Record<string, string>): ScreenCall => ({ query });

interface ScreenCall {
  query: Record<string, string>;
  /**
   * A check the service makes beyond the route's keys for this input (mirrors the code named in the comment). The
   * role must pass it as well as the route's checks to get 200; otherwise 403.
   */
  alsoNeeds?: (keys: ReadonlySet<string>) => boolean;
}

/**
 * Input a screen sends with its first request, for GET endpoints that cannot load without it: a filter (a view, a
 * kind, a year, a date range, a bank account) or the record a panel of a record screen belongs to (a PO, a customer,
 * an item). Keys are routes as the route table names them; several calls per route test each variant. Every other
 * endpoint is called with no query string. Values come from the demo data.
 */
const SCREEN_INPUT: Record<string, (d: DemoRefs) => ScreenCall[]> = {
  // tracking.routes.ts: procurement needs purch.view; sales needs sales.view and fg.view or fin.view.
  'GET /api/v1/document-tracking/': () => [
    { query: { view: 'procurement' }, alsoNeeds: (k) => k.has('purch.view') },
    { query: { view: 'sales' }, alsoNeeds: (k) => k.has('sales.view') && (k.has('fg.view') || k.has('fin.view')) },
  ],
  'GET /api/v1/dashboard/lots': () => [{ query: { kind: 'expiry' } }, { query: { kind: 'retest' } }],
  'GET /api/v1/purch/controlled-quotas/report': () => [{ query: { year: '2026' } }],
  'GET /api/v1/inv/controlled-register': (d) => [{ query: { itemId: d.controlledItemId, from: '2026-07-01', to: '2026-11-30' } }],
  'GET /api/v1/traceability/search': () => [{ query: { q: 'DM' } }],
  'GET /api/v1/fin/bank/statement-lines': (d) => [{ query: { accountId: d.bankAccountId } }],
  'GET /api/v1/fin/bank/book-lines': (d) => [{ query: { accountId: d.bankAccountId } }],
  'GET /api/v1/fin/customer-ledger': (d) => [{ query: { customerId: d.customerId } }],
  'GET /api/v1/fin/invoice-sources': (d) => [{ query: { customerId: d.customerId } }],
  'GET /api/v1/fin/receipt-proposal': (d) => [{ query: { customerId: d.customerId } }],
  'GET /api/v1/fin/journals/impact': (d) => [{ query: { sourceType: 'PURCHASE_ORDER', sourceId: d.poId } }],
  'GET /api/v1/core/status-history': (d) => [{ query: { table: 'purch.purchase_orders', recordId: d.poId } }],
  'GET /api/v1/core/e-signatures': (d) => [{ query: { table: 'purch.purchase_orders', recordId: d.poId } }],
  'GET /api/v1/purch/grns/po-receipt': (d) => [call({ poId: d.poId }), call({ docNo: d.poDocNo })],
  'GET /api/v1/purch/grns/storage-warnings': (d) => [{ query: { locationId: d.locationId, items: d.materialItemId } }],
  'GET /api/v1/purch/igps/po': (d) => [{ query: { docNo: d.poDocNo } }],
  'GET /api/v1/purch/vendor-invoices/billable': (d) => [call({ poId: d.poId }), call({ vendorId: d.vendorId })],
  'GET /api/v1/purch/prs/quantities': (d) => [{ query: { items: d.materialItemId } }],
  'GET /api/v1/sales/formula-cost': (d) => [{ query: { itemId: d.fgItemId, uomId: d.fgUomId } }],
};

/**
 * GET endpoints without a path parameter that are not screens, or open one record the demo data does not hold
 * (reason per entry, like the GET /:id routes the filter leaves out); every listed route must exist.
 */
const NOT_A_SCREEN: Record<string, string> = {
  'GET /api/v1/master/prices': 'price of one item on a day (sales lines); 404 PRICE_NOT_FOUND until a price list is approved, and the demo data has none',
  'GET /api/v1/traceability/graph': 'trace of one lot or batch; the demo data has no lot or batch yet',
  'GET /api/v1/traceability/recall.pdf': 'recall report of one lot or batch; the demo data has no lot or batch yet',
};

const screens: RouteEntry[] = routeTable().filter(
  (r) => r.method === 'GET' && !r.path.includes(':') && r.checks.length > 0 && !(r.route in NOT_A_SCREEN),
);

const tokens = new Map<string, string>();
let demo: DemoRefs;

async function one(sql: string): Promise<string> {
  const { rows } = await pool.query<{ v: string }>(sql);
  if (!rows[0]) throw new Error(`demo data lacks: ${sql}`);
  return rows[0].v;
}

beforeAll(async () => {
  await runDemoDataSeed({ nodeEnv: 'development', databaseUrl, demoPassword: DEMO });
  for (const role of ROLE_SEEDS) {
    const res = await request(app).post('/api/v1/core/auth/login').send({ username: demoUsername(role.code), password: DEMO });
    if (res.status !== 200) throw new Error(`demo user of ${role.code} cannot sign in: ${res.status} ${JSON.stringify(res.body)}`);
    tokens.set(role.code, res.body.accessToken as string);
  }
  const banks = await request(app).get('/api/v1/fin/bank/accounts').set('Authorization', `Bearer ${tokens.get('FINANCE_MANAGER')}`);
  if (banks.status !== 200 || !banks.body[0]) throw new Error(`no bank account to open: ${banks.status} ${JSON.stringify(banks.body)}`);
  const controlled = await request(app)
    .post('/api/v1/master/items')
    .set('Authorization', `Bearer ${tokens.get('WAREHOUSE_MANAGER')}`)
    .send({
      code: 'DM-CS-001', name: 'Demo controlled API', type: 'API', isControlled: true, shelfLifeDays: 1095, retestDays: 365,
      baseUomId: await one(`SELECT base_uom_id::text AS v FROM master.items WHERE type = 'API' ORDER BY id LIMIT 1`),
      categoryId: await one(`SELECT category_id::text AS v FROM master.items WHERE type = 'API' ORDER BY id LIMIT 1`),
    });
  if (controlled.status !== 201) throw new Error(`controlled item not created: ${controlled.status} ${JSON.stringify(controlled.body)}`);
  demo = {
    poId: await one(`SELECT id::text AS v FROM purch.purchase_orders WHERE status = 'APPROVED' ORDER BY id LIMIT 1`),
    poDocNo: await one(`SELECT doc_no AS v FROM purch.purchase_orders WHERE status = 'APPROVED' ORDER BY id LIMIT 1`),
    vendorId: await one(`SELECT vendor_id::text AS v FROM purch.purchase_orders WHERE status = 'APPROVED' ORDER BY id LIMIT 1`),
    customerId: await one(`SELECT id::text AS v FROM master.customers ORDER BY id LIMIT 1`),
    fgItemId: await one(`SELECT i.id::text AS v FROM master.products p JOIN master.items i ON i.id = p.item_id ORDER BY p.id LIMIT 1`),
    fgUomId: await one(`SELECT i.base_uom_id::text AS v FROM master.products p JOIN master.items i ON i.id = p.item_id ORDER BY p.id LIMIT 1`),
    materialItemId: await one(`SELECT id::text AS v FROM master.items WHERE type = 'API' ORDER BY id LIMIT 1`),
    controlledItemId: String(controlled.body.id),
    locationId: await one(`SELECT id::text AS v FROM master.locations ORDER BY id LIMIT 1`),
    bankAccountId: String((banks.body as { id: string }[])[0]!.id),
  };
}, 300_000);

afterAll(async () => {
  await pool.end();
});

describe('every screen loads for every role', () => {
  it('finds the list / report endpoints in the route table and keeps the exception lists honest', () => {
    expect(screens.length).toBeGreaterThan(100);
    const names = new Set(routeTable().map((r) => r.route));
    expect([...Object.keys(SCREEN_INPUT), ...Object.keys(NOT_A_SCREEN)].filter((k) => !names.has(k))).toEqual([]);
  });

  it.each(ROLE_SEEDS.map((r) => [r.code, r] as const))('%s: 200 with the key, 403 without', async (_code, role) => {
    const keys = new Set<string>(role.keys);
    const token = tokens.get(role.code)!;
    const wrong: string[] = [];
    for (const screen of screens) {
      const calls = SCREEN_INPUT[screen.route]?.(demo) ?? [{ query: {} }];
      for (const call of calls) {
        const expected = allowedFor(screen, keys) && (call.alsoNeeds?.(keys) ?? true) ? 200 : 403;
        const res = await request(app).get(screen.path).query(call.query).set('Authorization', `Bearer ${token}`);
        const ok = res.status === expected && (expected === 200 || res.body?.error?.code === 'FORBIDDEN');
        if (!ok) {
          const q = new URLSearchParams(call.query).toString();
          wrong.push(`${screen.route}${q ? `?${q}` : ''}: expected ${expected}, got ${res.status} ${JSON.stringify(res.body?.error ?? '').slice(0, 200)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  }, 300_000);
});
