// Idempotent seed: running it twice changes nothing.
// 1. Sync core.permissions with packages/shared/src/permissions.ts (insert new, update text, deactivate removed).
// 2. Sync roles with seed/roles.ts (= docs/roles.md): create missing roles and add missing keys to existing
//    roles. Keys are never removed: if a seeded role holds an active key that roles.md does not list, the seed
//    stops and writes nothing until the owner decides (RoleBundleDriftError). Keys that need a QA countersign
//    are added directly: the seed runs as SYSTEM from the approved roles.md (decisions.md, 18-11-2026).
// 3. Number series and the placeholder approval matrix; finance PLACEHOLDER chart, posting rules and tax codes
//    (seed/finance.ts).
// 4. Create the first admin from INITIAL_ADMIN_PASSWORD (forced change at first login).
// Acts as the SYSTEM user. Refuses to run in production without INITIAL_ADMIN_PASSWORD (decision Q7).
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Permissions, PermissionKeys, purchaseRequisitionRule, type RequestingDepartment } from '@albert/shared';
import { systemContext, withTransaction, type Tx } from '../client';
import { approvalRules, numberSeries, permissions, rolePermissions, roles, userCredentials, userRoles, users } from '../schema/core';
import { assertPasswordPolicy, hashPassword } from '../../core/auth/password';
import { FIRST_ADMIN_USERNAME, ROLE_SEEDS } from './roles';
import { seedFinance, type FinanceSeedReport } from './finance';
import { seedLandedCostTypes } from './procurement';

/**
 * Decision Q16 defaults: PO-2627-00042 (resets each fiscal year), AP26-0001 (resets each calendar year).
 * Journals (owner, 18-11-2026): JV-2627-00001 for manual journal vouchers only, SJ-2627-00001 for system
 * journals posted by modules (each names its source document).
 */
export const DEFAULT_SERIES = [
  { docType: 'PO', name: 'Purchase order', prefix: 'PO', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Quotations (M5 task 3, 0047), e.g. QT-2627-00001; every version keeps the number (format: agent default, PENDING OWNER).
  { docType: 'QUOTATION', name: 'Quotation', prefix: 'QT', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Sales orders (M5 task 4, 0049), e.g. SO-2627-00001 (format: agent default, PENDING OWNER).
  { docType: 'SALES_ORDER', name: 'Sales order', prefix: 'SO', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'PR', name: 'Purchase requisition', prefix: 'PR', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'IGP', name: 'Inward gate pass', prefix: 'IGP', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'IMPORT_RECORD', name: 'Import record', prefix: 'IMP', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'CUSTOMER_ENQUIRY', name: 'Customer enquiry', prefix: 'ENQ', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'RFQ', name: 'Request for quotation', prefix: 'RFQ', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'GRN', name: 'Goods received note', prefix: 'GRN', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Material lot numbers given at GRN posting (M3 task 3; format: agent default, PENDING OWNER), e.g. ML26-00001.
  { docType: 'MATERIAL_LOT', name: 'Material lot number', prefix: 'ML', pattern: '{PREFIX}{YY}-{SEQ:5}', reset: 'CALENDAR_YEAR' },
  // Landed-cost charges (M3 task 4, 0029), e.g. LC-2627-00001 (format: agent default, PENDING OWNER).
  { docType: 'LANDED_COST', name: 'Landed cost charge', prefix: 'LC', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Vendor invoices and payments (M3 task 5, 0031), e.g. VI-2627-00001 / VP-2627-00001 (format: agent default, PENDING OWNER).
  { docType: 'VENDOR_INVOICE', name: 'Vendor invoice', prefix: 'VI', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'VENDOR_PAYMENT', name: 'Vendor payment', prefix: 'VP', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Debit notes (M3 task 5b, 0032), e.g. DN-2627-00001 (owner 2026-11-26).
  { docType: 'DEBIT_NOTE', name: 'Vendor debit note', prefix: 'DN', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Certificates of analysis (M4 task 4, 0039), e.g. COA-2627-00001 (format from the build plan).
  { docType: 'COA', name: 'Certificate of analysis', prefix: 'COA', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // OOS investigations (M4 task 4b, 0040), e.g. OOS-2627-00001 (owner 2026-11-27).
  { docType: 'OOS', name: 'OOS investigation', prefix: 'OOS', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'BATCH', name: 'Batch number', prefix: 'AP', pattern: '{PREFIX}{YY}-{SEQ:4}', reset: 'CALENDAR_YEAR' },
  { docType: 'DELIVERY_ORDER', name: 'Delivery order', prefix: 'DO', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'RETURN_RECEIPT', name: 'Customer return receipt', prefix: 'SR', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'SALES_INVOICE', name: 'Sales invoice', prefix: 'SI', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'OPENING_AR', name: 'Opening customer invoice', prefix: 'OAR', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'OPENING_AP', name: 'Opening vendor invoice', prefix: 'OAP', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'CREDIT_NOTE', name: 'Customer credit note', prefix: 'CN', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'CUSTOMER_RECEIPT', name: 'Customer receipt', prefix: 'CR', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'DEVIATION', name: 'QA deviation', prefix: 'DEV', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'JV', name: 'Manual journal voucher', prefix: 'JV', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'SJ', name: 'System journal', prefix: 'SJ', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'STOCK_ADJUSTMENT', name: 'Stock adjustment', prefix: 'SA', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  { docType: 'CYCLE_COUNT', name: 'Cycle count sheet', prefix: 'CC', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Owner 2026-12-04 (PRC-05, 0090): letters of credit, e.g. LOC-2627-00001 (not LC: landed-cost charges use LC).
  { docType: 'LETTER_OF_CREDIT', name: 'Letter of credit', prefix: 'LOC', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
  // Owner 2026-12-04 (FIN-06, 0091): fixed asset register numbers, e.g. FA-00001 (never reset).
  { docType: 'FIXED_ASSET', name: 'Fixed asset', prefix: 'FA', pattern: '{PREFIX}-{SEQ:5}', reset: 'NEVER' },
  // PLN-03 (0107): material requirements plans, e.g. MRP-2627-00001 (format: agent default, PENDING OWNER).
  { docType: 'MRP_PLAN', name: 'Material requirements plan', prefix: 'MRP', pattern: '{PREFIX}-{FY}-{SEQ:5}', reset: 'FISCAL_YEAR' },
] as const;

/**
 * Approval matrix from docs/architecture.md §3 — PLACEHOLDER limits until Finance confirms.
 * Bands: (lower exclusive, upper inclusive]. Same stepNo = parallel ("and"); higher = after ("then").
 */
export const DEFAULT_APPROVAL_RULES: {
  docType: string;
  measure: 'AMOUNT_PKR' | 'PERCENT' | 'NONE';
  bands: { lower: string | null; upper: string | null; steps: [number, string][] }[];
}[] = [
  {
    docType: 'PO',
    measure: 'AMOUNT_PKR',
    bands: [
      { lower: null, upper: '500000', steps: [[1, 'PURCHASE_MANAGER']] },
      { lower: '500000', upper: '5000000', steps: [[1, 'FINANCE_MANAGER']] },
      { lower: '5000000', upper: null, steps: [[1, 'PURCHASE_MANAGER'], [2, 'FINANCE_MANAGER']] },
    ],
  },
  {
    docType: 'QUOTATION_DISCOUNT',
    measure: 'PERCENT',
    bands: [
      { lower: null, upper: '5', steps: [[1, 'SALES_MANAGER']] },
      { lower: '5', upper: null, steps: [[1, 'SALES_MANAGER'], [2, 'FINANCE_MANAGER']] },
    ],
  },
  // 0048 (owner request 30-11-2026): a quotation line below its cost sheet adds a Finance Manager step to the
  // QUOTATION_DISCOUNT approval, whatever the band (added after the band's steps; not a document type of its own).
  { docType: 'QUOTATION_BELOW_COST', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  // 0045 (agent default 30-11-2026, PENDING OWNER): a new or copied price list is approved by a Sales Manager.
  { docType: 'PRICE_LIST', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'SALES_MANAGER']] }] },
  { docType: 'JOURNAL', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  { docType: 'CREDIT_NOTE', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'SALES_MANAGER']] }] },
  { docType: 'CREDIT_NOTE_HIGH', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  { docType: 'SO_CREDIT', measure: 'AMOUNT_PKR', bands: [{ lower: '0', upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  // Owner 2026-12-03 (core enhancement 3): CFO → Director → Managing Director, fixed (RequiredApprovalChains).
  {
    docType: 'VENDOR_PAYMENT',
    measure: 'AMOUNT_PKR',
    bands: [{ lower: null, upper: null, steps: [[1, 'CFO'], [2, 'DIRECTOR'], [3, 'MANAGING_DIRECTOR']] }],
  },
  // Owner 2026-11-26: the approval matrix applies to debit notes; one band, Finance Manager (Owner — confirmed 2026-11-27).
  { docType: 'DEBIT_NOTE', measure: 'AMOUNT_PKR', bands: [{ lower: null, upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  {
    docType: 'STOCK_ADJUSTMENT',
    measure: 'AMOUNT_PKR',
    // Core enhancement 4 (band agent default 04-12-2026, confirmed by the owner 04-12): Finance Manager; above
    // PKR 100,000 the CFO approves after them. GMP items add STOCK_ADJUSTMENT_GMP beside step 1 (owner 2026-12-04).
    bands: [
      { lower: null, upper: '100000', steps: [[1, 'FINANCE_MANAGER']] },
      { lower: '100000', upper: null, steps: [[1, 'FINANCE_MANAGER'], [2, 'CFO']] },
    ],
  },
  // Owner 2026-12-04: the QA Manager approves a stock adjustment only when a line is of a GMP item type.
  { docType: 'STOCK_ADJUSTMENT_GMP', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'QA_MANAGER']] }] },
  { docType: 'AVL', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'QA_MANAGER']] }] },
  { docType: 'RFQ_WAIVER', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'PURCHASE_MANAGER']] }] },
  // PRC-04 (0106): an over-budget requisition adds a Finance Manager step after the department's.
  { docType: 'PURCHASE_REQUISITION_OVER_BUDGET', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'FINANCE_MANAGER']] }] },
  { docType: 'MASTER_FORMULA', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'QA_MANAGER']] }] },
  { docType: 'BATCH_CLOSE', measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, 'PRODUCTION_MANAGER']] }] },
];

const requisitionAuthorities: Record<RequestingDepartment, string> = {
  Procurement: 'PURCHASE_MANAGER', Production: 'PRODUCTION_MANAGER', Warehouse: 'WAREHOUSE_MANAGER',
  Finance: 'FINANCE_MANAGER', Sales: 'SALES_MANAGER', QC: 'QC_MANAGER', QA: 'QA_MANAGER',
};
for (const [department, role] of Object.entries(requisitionAuthorities) as [RequestingDepartment, string][]) {
  DEFAULT_APPROVAL_RULES.push({
    docType: purchaseRequisitionRule(department), measure: 'NONE', bands: [{ lower: null, upper: null, steps: [[1, role]] }],
  });
}

export interface SeedOptions {
  nodeEnv: 'development' | 'test' | 'production';
  initialAdminPassword?: string;
  /**
   * Reference data only (M10, `seed-reference`): permissions, roles, number series, approval rules, the
   * placeholder chart / posting rules / tax codes and landed-cost types. No user is created and no password is
   * read; the first admin comes from the one-time `bootstrap-admin` command. Company settings need no rows:
   * every setting has its default in code (core/settings).
   */
  referenceOnly?: boolean;
}

export interface SeedReport extends FinanceSeedReport {
  permissionsCreated: number;
  permissionsUpdated: number;
  permissionsDeactivated: number;
  rolesCreated: string[];
  /** Keys added to roles that already existed, per role code. */
  keysAdded: Record<string, string[]>;
  seriesCreated: string[];
  approvalRulesCreated: string[];
  /** Doc types whose active rules were still an earlier seed default the owner has since replaced. */
  approvalRulesReplaced: string[];
  landedCostTypesCreated: string[];
  adminCreated: boolean;
  /** Why the admin was not created, when it was not. */
  adminSkipped?: string;
}

export async function runSeed(opts: SeedOptions): Promise<SeedReport> {
  if (opts.referenceOnly && opts.initialAdminPassword) {
    throw new Error('Seed refused: the reference seed creates no user; use bootstrap-admin for the first admin');
  }
  if (opts.nodeEnv === 'production' && !opts.referenceOnly && !opts.initialAdminPassword) {
    throw new Error('Seed refused: INITIAL_ADMIN_PASSWORD must be set in production');
  }
  // Check the policy before touching the database, so a bad password fails fast.
  if (opts.initialAdminPassword) assertPasswordPolicy(opts.initialAdminPassword, FIRST_ADMIN_USERNAME);

  return withTransaction(systemContext('seed'), async (tx) => {
    const report: SeedReport = {
      permissionsCreated: 0,
      permissionsUpdated: 0,
      permissionsDeactivated: 0,
      rolesCreated: [],
      keysAdded: {},
      seriesCreated: [],
      approvalRulesCreated: [],
      approvalRulesReplaced: [],
      accountsCreated: [],
      postingRulesCreated: [],
      taxCodesCreated: [],
      landedCostTypesCreated: [],
      adminCreated: false,
    };
    await syncPermissions(tx, report);
    await syncRoles(tx, report);
    await createMissingSeries(tx, report);
    await createMissingApprovalRules(tx, report);
    await seedFinance(tx, report);
    report.landedCostTypesCreated = await seedLandedCostTypes(tx);
    if (opts.referenceOnly) report.adminSkipped = 'reference data only';
    else await createFirstAdmin(tx, opts.initialAdminPassword, report);
    return report;
  });
}

async function syncPermissions(tx: Tx, report: SeedReport): Promise<void> {
  const existing = await tx.select().from(permissions);
  const byKey = new Map(existing.map((p) => [p.key, p]));

  for (const key of PermissionKeys) {
    const def = Permissions[key];
    const row = byKey.get(key);
    if (!row) {
      await tx.insert(permissions).values({ key, class: def.class, description: def.description });
      report.permissionsCreated += 1;
    } else if (row.class !== def.class || row.description !== def.description || !row.isActive) {
      // A class change on a key that roles already use is refused by the database (ROLE_ADMIN_CONFLICT).
      await tx
        .update(permissions)
        .set({ class: def.class, description: def.description, isActive: true })
        .where(eq(permissions.id, row.id));
      report.permissionsUpdated += 1;
    }
  }

  const codeKeys = new Set<string>(PermissionKeys);
  const removed = existing.filter((p) => p.isActive && !codeKeys.has(p.key)).map((p) => p.id);
  if (removed.length > 0) {
    await tx.update(permissions).set({ isActive: false }).where(inArray(permissions.id, removed));
    report.permissionsDeactivated = removed.length;
  }
}

/** Seeded roles hold active keys that docs/roles.md does not list. The seed stops; nothing is written. */
export class RoleBundleDriftError extends Error {
  constructor(readonly extraKeys: Record<string, string[]>) {
    super(
      'Seed stopped: these roles hold keys that docs/roles.md does not list. The seed never removes keys; ' +
        'decide per key (add it to docs/roles.md + seed/roles.ts, or remove it on the Roles page), then re-run.\n' +
        Object.entries(extraKeys)
          .map(([role, keys]) => `  ${role}: ${keys.join(', ')}`)
          .join('\n'),
    );
    this.name = 'RoleBundleDriftError';
  }
}

/** Audit reason on every role row the seed writes. */
export const ROLE_SYNC_REASON =
  'seed: role bundle synced from approved docs/roles.md (SYSTEM; countersign exception, decisions.md 18-11-2026)';

async function syncRoles(tx: Tx, report: SeedReport): Promise<void> {
  const keyToId = new Map((await tx.select({ id: permissions.id, key: permissions.key }).from(permissions)).map((p) => [p.key, p.id]));
  const existingRoles = new Map((await tx.select({ id: roles.id, code: roles.code }).from(roles)).map((r) => [r.code, r.id]));

  // Current bundles (active keys only: a deactivated key grants nothing and is not drift).
  const held = new Map<string, Set<string>>();
  const heldRows = await tx
    .select({ code: roles.code, key: permissions.key })
    .from(rolePermissions)
    .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(eq(permissions.isActive, true));
  for (const r of heldRows) {
    const set = held.get(r.code) ?? new Set<string>();
    set.add(r.key);
    held.set(r.code, set);
  }

  // 1. Before writing anything: refuse if a seeded role holds keys that roles.md does not list.
  //    Roles that are not in roles.md (created later on the Roles page) are not checked.
  const extras: Record<string, string[]> = {};
  for (const seed of ROLE_SEEDS) {
    if (!existingRoles.has(seed.code)) continue;
    const wanted = new Set<string>(seed.keys);
    const extra = [...(held.get(seed.code) ?? [])].filter((k) => !wanted.has(k)).sort();
    if (extra.length > 0) extras[seed.code] = extra;
  }
  if (Object.keys(extras).length > 0) throw new RoleBundleDriftError(extras);

  // 2. Create missing roles; add missing keys to existing roles. Never remove a key.
  let reasonSet = false;
  for (const seed of ROLE_SEEDS) {
    const existingId = existingRoles.get(seed.code);
    const missing = seed.keys.filter((k) => !(held.get(seed.code)?.has(k) ?? false));
    if (existingId && missing.length === 0) continue;
    if (!reasonSet) {
      await tx.execute(sql`select set_config('app.reason', ${ROLE_SYNC_REASON}, true)`);
      reasonSet = true;
    }
    let roleId = existingId;
    if (!roleId) {
      const [role] = await tx.insert(roles).values({ code: seed.code, name: seed.name }).returning({ id: roles.id });
      if (!role) throw new Error(`Seed: role ${seed.code} was not created`);
      roleId = role.id;
      report.rolesCreated.push(seed.code);
    } else {
      report.keysAdded[seed.code] = [...missing].sort();
    }
    const id = roleId;
    const rows = missing.map((key) => {
      const permissionId = keyToId.get(key);
      if (!permissionId) throw new Error(`Seed: permission ${key} missing for role ${seed.code}`);
      return { roleId: id, permissionId };
    });
    // A (role, key) row can already exist when the key was inactive and is active again: keep it.
    await tx.insert(rolePermissions).values(rows).onConflictDoNothing();
  }
  if (reasonSet) await tx.execute(sql`select set_config('app.reason', 'seed', true)`);
}

/**
 * The default series (decision Q16, plus JV and SJ for journals). Other document types add their series in their own
 * milestone. Existing series are never changed (the admin may have edited them).
 */
async function createMissingSeries(tx: Tx, report: SeedReport): Promise<void> {
  const existing = new Set((await tx.select({ docType: numberSeries.docType }).from(numberSeries)).map((s) => s.docType));
  for (const s of DEFAULT_SERIES) {
    if (existing.has(s.docType)) continue;
    await tx.insert(numberSeries).values(s);
    report.seriesCreated.push(s.docType);
  }
}

/**
 * Earlier seed defaults the owner has replaced: a database whose active rule set is still exactly the old default
 * (these steps; a step without amounts is in the one band without limits) gets the new default. A rule set changed on
 * the Approval rules page is left alone.
 */
type OldStep = [stepNo: number, roleCode: string, lower?: string | null, upper?: string | null];
const SUPERSEDED_APPROVAL_DEFAULTS: { docType: string; steps: OldStep[]; why: string }[] = [
  { docType: 'VENDOR_PAYMENT', steps: [[1, 'FINANCE_MANAGER']], why: 'owner 2026-12-03: vendor payments approved CFO → Director → Managing Director' },
  {
    docType: 'STOCK_ADJUSTMENT',
    steps: [[1, 'FINANCE_MANAGER'], [1, 'QA_MANAGER']],
    why: 'core enhancement 4: stock adjustments above PKR 100,000 add a CFO step (agent default, PENDING OWNER)',
  },
  {
    docType: 'STOCK_ADJUSTMENT',
    steps: [
      [1, 'FINANCE_MANAGER', null, '100000'],
      [1, 'QA_MANAGER', null, '100000'],
      [1, 'FINANCE_MANAGER', '100000', null],
      [1, 'QA_MANAGER', '100000', null],
      [2, 'CFO', '100000', null],
    ],
    why: 'owner 2026-12-04: the QA Manager approves stock adjustments of GMP items only (rule set STOCK_ADJUSTMENT_GMP)',
  },
];
const sameAmount = (a: string | null, b: string | null | undefined) => (a === null || b == null ? a === (b ?? null) : Number(a) === Number(b));

async function replaceSupersededApprovalRules(tx: Tx, report: SeedReport): Promise<void> {
  for (const old of SUPERSEDED_APPROVAL_DEFAULTS) {
    const active = await tx
      .select({ stepNo: approvalRules.stepNo, roleCode: roles.code, lower: approvalRules.lowerAmount, upper: approvalRules.upperAmount })
      .from(approvalRules)
      .innerJoin(roles, eq(roles.id, approvalRules.roleId))
      .where(and(eq(approvalRules.docType, old.docType), eq(approvalRules.isActive, true)));
    const same =
      active.length === old.steps.length &&
      active.every((r) =>
        old.steps.some(([n, code, lower, upper]) => n === r.stepNo && code === r.roleCode && sameAmount(r.lower, lower) && sameAmount(r.upper, upper)),
      );
    if (!same) continue;
    await tx.execute(sql`select set_config('app.reason', ${`seed: ${old.why}`}, true)`);
    await tx.update(approvalRules).set({ isActive: false }).where(and(eq(approvalRules.docType, old.docType), eq(approvalRules.isActive, true)));
    report.approvalRulesReplaced.push(old.docType);
    await tx.execute(sql`select set_config('app.reason', 'seed', true)`);
  }
}

/** Placeholder approval matrix for doc types that have no active rules yet. Existing rule sets are kept. */
async function createMissingApprovalRules(tx: Tx, report: SeedReport): Promise<void> {
  await replaceSupersededApprovalRules(tx, report);
  const existing = new Set(
    (await tx.select({ docType: approvalRules.docType }).from(approvalRules).where(eq(approvalRules.isActive, true))).map((r) => r.docType),
  );
  const roleIds = new Map((await tx.select({ id: roles.id, code: roles.code }).from(roles)).map((r) => [r.code, r.id]));
  for (const set of DEFAULT_APPROVAL_RULES) {
    if (existing.has(set.docType)) continue;
    const rows = set.bands.flatMap((b) =>
      b.steps.map(([stepNo, roleCode]) => {
        const roleId = roleIds.get(roleCode);
        if (!roleId) throw new Error(`Seed: role ${roleCode} missing for approval rule ${set.docType}`);
        return {
          docType: set.docType,
          measure: set.measure,
          lowerAmount: set.measure === 'AMOUNT_PKR' ? b.lower : null,
          upperAmount: set.measure === 'AMOUNT_PKR' ? b.upper : null,
          lowerPercent: set.measure === 'PERCENT' ? b.lower : null,
          upperPercent: set.measure === 'PERCENT' ? b.upper : null,
          stepNo,
          roleId,
        };
      }),
    );
    await tx.insert(approvalRules).values(rows);
    report.approvalRulesCreated.push(set.docType);
  }
}

async function createFirstAdmin(tx: Tx, password: string | undefined, report: SeedReport): Promise<void> {
  const [existing] = await tx
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(${users.username}) = ${FIRST_ADMIN_USERNAME}`);
  if (existing) {
    report.adminSkipped = 'already exists';
    return;
  }
  if (!password) {
    report.adminSkipped = 'INITIAL_ADMIN_PASSWORD not set';
    return;
  }
  await insertFirstAdmin(tx, password);
  report.adminCreated = true;
}

/**
 * The first admin: username "admin", System Admin role only, forced password change at first login.
 * Used by the development seed and by the one-time production bootstrap (seed/bootstrap-admin.ts).
 */
export async function insertFirstAdmin(tx: Tx, password: string): Promise<string> {
  const [adminRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.code, 'SYSTEM_ADMIN'));
  if (!adminRole) throw new Error('Seed: SYSTEM_ADMIN role missing');

  const [admin] = await tx
    .insert(users)
    .values({ username: FIRST_ADMIN_USERNAME, fullName: 'System Administrator', mustChangePassword: true })
    .returning({ id: users.id });
  if (!admin) throw new Error('Seed: admin user was not created');

  await tx.insert(userCredentials).values({ userId: admin.id, passwordHash: await hashPassword(password) });
  await tx.update(users).set({ passwordChangedAt: new Date() }).where(eq(users.id, admin.id));
  await tx.insert(userRoles).values({ userId: admin.id, roleId: adminRole.id });
  return admin.id;
}

/** For tests and reports: the permission keys a role currently holds. */
export async function roleKeys(tx: Tx, roleCode: string): Promise<string[]> {
  const rows = await tx
    .select({ key: permissions.key })
    .from(rolePermissions)
    .innerJoin(roles, eq(roles.id, rolePermissions.roleId))
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(and(eq(roles.code, roleCode), eq(permissions.isActive, true)));
  return rows.map((r) => r.key).sort();
}
