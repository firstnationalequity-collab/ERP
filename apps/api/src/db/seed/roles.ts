// Phase 1 roles and their permission bundles — a transcription of docs/roles.md ("Role → keys").
// Change docs/roles.md first, then this file (a test keeps them identical). The seed creates missing roles
// and ADDS missing keys to existing roles; it never removes a key — if a role holds a key not listed here,
// the seed stops for the owner's decision (decisions.md 18-11-2026).
// master.item.manage → Warehouse Manager + Purchase Manager; master.formula.manage → Production Manager
// (owner decision, corrected 18-11-2026; migration 0010 removed the earlier Planner / QA Officer grants).
import { ViewPermissionKeys, type PermissionKey } from '@albert/shared';

export interface RoleSeed {
  code: string;
  name: string;
  keys: readonly PermissionKey[];
}

/** Every role except the SYSTEM user holds the approvals inbox. */
const INBOX: PermissionKey = 'core.approval.inbox';

const roles: RoleSeed[] = [
  {
    code: 'CEO',
    name: 'CEO / Director',
    keys: ViewPermissionKeys.filter((k) => k !== INBOX), // all view keys and nothing else
  },
  {
    code: 'SALES_EXECUTIVE',
    name: 'Sales Executive',
    keys: ['sales.view', 'master.view', 'inv.stock.view', 'fg.view', 'master.customer.manage', 'sales.quotation.manage', 'sales.order.manage'],
  },
  {
    code: 'SALES_MANAGER',
    name: 'Sales Manager',
    keys: ['dash.department.view', 'sales.view', 'master.view', 'inv.stock.view', 'fg.view', 'sales.quotation.approve', 'fin.credit_note.approve', 'master.customer.approve',
      'master.product.manage', 'master.price.manage', 'master.price.approve'],
  },
  {
    code: 'ACCOUNTANT',
    name: 'Accountant',
    keys: ['fin.view', 'fin.report.view', 'purch.view', 'master.view', 'fin.journal.manage', 'fin.invoice.manage', 'fin.bank.reconcile', 'fin.debit_note.manage', 'fin.lc.manage', 'fin.asset.manage'],
  },
  {
    code: 'AR_OFFICER',
    name: 'AR Officer',
    keys: ['fin.view', 'sales.view', 'fg.view', 'master.view', 'fin.invoice.manage', 'fin.receipt.manage'],
  },
  {
    code: 'AP_OFFICER',
    name: 'AP Officer',
    keys: ['fin.view', 'purch.view', 'master.view', 'fin.payment.manage'],
  },
  {
    code: 'FINANCE_MANAGER',
    name: 'Finance Manager',
    keys: [
      'dash.department.view', 'fin.view', 'fin.report.view', 'fin.costing.view', 'sales.view', 'purch.view', 'inv.stock.view', 'master.view',
      'fin.budget.manage', 'fin.bank.lock', 'fin.journal.approve', 'fin.journal.reverse', 'sales.order.credit_override', 'sales.quotation.approve', 'purch.po.approve',
      'inv.adjustment.approve', 'core.period.manage', 'core.period.close', 'fin.approval_rules.countersign',
      'fin.master.manage', 'fin.rate.manage', 'fin.cost_rate.manage', 'fin.inventory_account.map', 'purch.landed_cost.correct', 'fin.invoice.match_release',
      'fin.settings.manage', 'fin.opening.import',
      'fin.fbr.retry', 'fin.invoice.reverse', 'fin.receipt.reverse', 'fin.credit_note.approve', 'fin.credit_note.reverse', 'fin.payment.reverse', 'fin.debit_note.approve', 'fin.debit_note.reverse', 'fin.lc.reverse', 'fin.asset.dispose', 'fin.asset.reverse',
    ],
  },
  {
    code: 'PURCHASE_OFFICER',
    name: 'Purchase Officer',
    keys: ['purch.view', 'master.view', 'inv.stock.view', 'purch.pr.manage', 'purch.po.manage', 'master.vendor.manage', 'purch.landed_cost.manage'],
  },
  {
    code: 'PURCHASE_MANAGER',
    name: 'Purchase Manager',
    keys: ['dash.department.view', 'purch.view', 'master.view', 'inv.stock.view', 'purch.po.approve', 'purch.po.authorize_excess', 'master.vendor.approve', 'master.item.manage'],
  },
  {
    code: 'GATE_OFFICER',
    name: 'Gate Officer',
    keys: ['purch.igp.create'],
  },
  {
    code: 'STOREKEEPER',
    name: 'Storekeeper',
    keys: [
      'inv.stock.view', 'purch.view', 'prod.view', 'fg.view', 'master.view',
      'purch.grn.post', 'inv.movement.post', 'inv.label.print', 'fg.delivery.manage', 'fg.dispatch.post',
    ],
  },
  {
    code: 'WAREHOUSE_MANAGER',
    name: 'Warehouse Manager',
    keys: [
      'dash.department.view', 'qa.trace.view', 'inv.stock.view', 'purch.view', 'prod.view', 'fg.view', 'master.view',
      'inv.adjustment.request', 'purch.grn.reverse', 'fg.gatepass.approve', 'fg.delivery.manage', 'inv.lot.dispose', 'master.location.manage', 'master.item.manage', 'inv.opening.import',
    ],
  },
  {
    code: 'PLANNER',
    name: 'Planner',
    keys: ['prod.view', 'sales.view', 'inv.stock.view', 'master.view', 'prod.order.manage', 'prod.plan.manage', 'purch.pr.manage'],
  },
  {
    code: 'PRODUCTION_OPERATOR',
    name: 'Production Operator',
    keys: ['prod.view', 'prod.stage.sign'],
  },
  {
    code: 'PRODUCTION_SUPERVISOR',
    name: 'Production Supervisor',
    keys: ['prod.view', 'inv.stock.view', 'prod.stage.sign', 'prod.output.verify', 'prod.batch.close'],
  },
  {
    code: 'PRODUCTION_MANAGER',
    name: 'Production Manager',
    keys: ['dash.department.view', 'prod.view', 'qa.view', 'inv.stock.view', 'master.view', 'prod.batch.approve_close', 'prod.extra_issue.approve', 'prod.order.cancel_released', 'qa.deviation.manage', 'master.formula.manage', 'master.production_line.manage', 'prod.settings.manage'],
  },
  {
    code: 'QC_ANALYST',
    name: 'QC Analyst',
    keys: ['qa.trace.view', 'qc.view', 'inv.stock.view', 'master.view', 'qc.result.enter', 'qc.spec.manage'],
  },
  {
    code: 'QC_MANAGER',
    name: 'QC Manager',
    keys: ['dash.department.view', 'qa.trace.view', 'qc.view', 'inv.stock.view', 'master.view', 'qc.result.review', 'qc.lot.change_status', 'qc.coa.issue', 'qc.spec.approve', 'qc.oos.close', 'qc.lot.correct_dates'],
  },
  {
    code: 'QA_OFFICER',
    name: 'QA Officer',
    keys: ['qa.trace.view', 'qa.view', 'qc.view', 'prod.view', 'master.view', 'qa.deviation.manage', 'qa.line_clearance.verify'],
  },
  {
    code: 'QA_MANAGER',
    name: 'QA Manager',
    keys: [
      'dash.department.view', 'qa.trace.view', 'qa.view', 'qc.view', 'prod.view', 'inv.stock.view', 'master.view', 'core.audit.view',
      'qa.deviation.manage', 'qa.deviation.close', 'qa.batch.release', 'qa.lot.hold', 'qa.lot.witness', 'qa.lot.reject_fg',
      'qa.access.countersign', 'master.avl.approve', 'master.formula.approve', 'inv.adjustment.approve',
      'qa.product.countersign', 'master.item.approve', 'qa.attachment.countersign', 'qa.controlled.manage',
      'qa.settings.manage', 'qa.settings.countersign',
    ],
  },
  {
    code: 'SYSTEM_ADMIN',
    name: 'System Admin',
    keys: ['core.audit.view', 'core.user.manage', 'core.role.manage', 'core.settings.manage'],
  },
  // Core enhancement 3 (owner 2026-12-03): vendor payments are approved CFO → Director → Managing Director, one
  // step each (RequiredApprovalChains.VENDOR_PAYMENT); the AP Officer creates and submits them.
  {
    code: 'CFO',
    name: 'CFO',
    keys: ['dash.department.view', 'fin.view', 'fin.report.view', 'fin.costing.view', 'purch.view', 'master.view', 'inv.stock.view', 'fin.payment.approve', 'inv.adjustment.approve'],
  },
  {
    code: 'DIRECTOR',
    name: 'Director',
    keys: ['fin.view', 'fin.report.view', 'purch.view', 'master.view', 'fin.payment.approve'],
  },
  {
    code: 'MANAGING_DIRECTOR',
    name: 'Managing Director',
    keys: ['fin.view', 'fin.report.view', 'purch.view', 'master.view', 'fin.payment.approve'],
  },
];

export const ROLE_SEEDS: readonly RoleSeed[] = roles.map((r) => ({
  ...r,
  keys: [...new Set<PermissionKey>([...r.keys, INBOX,
    ...(['SALES_MANAGER', 'FINANCE_MANAGER', 'PURCHASE_MANAGER', 'WAREHOUSE_MANAGER', 'PRODUCTION_MANAGER', 'QC_MANAGER', 'QA_MANAGER'].includes(r.code)
      ? ['purch.pr.approve'] as const : []),
  ])],
}));

export const FIRST_ADMIN_USERNAME = 'admin';
